const dgram = require("dgram");

// Symetrix native UDP subscribe/push protocol (confirmed against a Radius
// 12x8 EX; reference: https://github.com/PBCC-Global/symetrix-dsp-protocol/blob/main/docs/UDP-PROTOCOL.md)
//
// Frame = 16 byte header + N * 16 byte records, all fields big-endian uint32.
//
// Header: msg_type(0x00000200) sub(0x00000020) record_count reserved(0)
// Record (subscribe, client -> DSP):  tag(0x0002000A) period_ms index value(0)
// Record (push/snapshot, DSP -> client): tag(0x00010002) f2 index value(0-65535)

const HEADER_SIZE = 16;
const RECORD_SIZE = 16;

const MSG_TYPE_SUBSCRIBE_FRAME = 0x00000200;
const SUB_SUBSCRIBE_FRAME = 0x00000020;

const TAG_SUBSCRIBE = 0x0002000a;
const TAG_PUSH = 0x00010002;

// Max records per subscribe datagram. 16 + 50*16 = 816 bytes, comfortably
// under a typical 1500-byte MTU; keeps large controller counts from
// building a single oversized/fragmented UDP datagram.
const MAX_RECORDS_PER_FRAME = 50;

class SymetrixUdpFeedback {
  /**
   * @param {InstanceBase} instance - the Companion instance, used for logging
   *   and for pushing received values back into feedback/variable state via
   *   instance.setControlNumberVariable(index, value).
   * @param {Object} options
   * @param {string} options.host - DSP IP address
   * @param {number} [options.udpPort=49184] - DSP UDP subscribe/push port
   * @param {number} [options.sourcePort=49152] - local port to bind to.
   *   Some Symetrix units (confirmed: Radius 12x8 EX) silently drop
   *   subscribe frames unless the client is bound to this exact port.
   * @param {number} [options.periodMs=100] - requested push update period,
   *   per protocol one of 0, 50, 100, 1000
   * @param {number} [options.resubscribeIntervalMs=1000] - how often to
   *   resend the subscribe frame for all known controllers, as a keepalive
   * @param {boolean} [options.allowEphemeralFallback=false] - if binding to
   *   sourcePort fails, fall back to an OS-assigned ephemeral port instead
   *   of stopping. Leave this off on hardware that requires the fixed port
   *   (it will silently receive no push data on an ephemeral port instead
   *   of a helpful error).
   */
  constructor(instance, options) {
    this.instance = instance;
    // Use explicit undefined checks rather than `||` defaults: 0 is a
    // meaningful value for both sourcePort (bind to an OS-assigned
    // ephemeral port) and periodMs (protocol allows 0), and `x || default`
    // would incorrectly discard those.
    const withDefault = (value, fallback) =>
      value === undefined || value === null ? fallback : value;

    this.host = options.host;
    this.udpPort = withDefault(options.udpPort, 49184);
    this.sourcePort = withDefault(options.sourcePort, 49152);
    this.periodMs = withDefault(options.periodMs, 100);
    this.resubscribeIntervalMs = withDefault(options.resubscribeIntervalMs, 1000);
    this.allowEphemeralFallback = !!options.allowEphemeralFallback;

    this.socket = null;
    this.resubscribeTimer = null;
    this.controllers = new Set();
    this.bound = false;
    this.destroyed = false;
  }

  log(level, message) {
    if (this.instance && typeof this.instance.log === "function") {
      this.instance.log(level, `[UDP feedback] ${message}`);
    }
  }

  /**
   * Start the UDP client: bind the socket, wire up listeners, and start the
   * resubscribe keepalive timer.
   */
  start() {
    if (this.socket) {
      this.log("debug", "start() called while already running, ignoring");
      return;
    }

    this.destroyed = false;
    this._createAndBindSocket(this.sourcePort);
  }

  _createAndBindSocket(port) {
    const socket = dgram.createSocket("udp4");

    socket.on("error", (err) => {
      if (!this.bound) {
        // Bind failed.
        if (
          (err.code === "EADDRINUSE" || err.code === "EACCES") &&
          port === this.sourcePort &&
          this.allowEphemeralFallback
        ) {
          this.log(
            "warn",
            `Could not bind UDP source port ${this.sourcePort} (${err.code}). ` +
              `Falling back to an ephemeral port; this WILL NOT receive push data ` +
              `on hardware that requires source port ${this.sourcePort}.`
          );
          try {
            socket.close();
          } catch (e) {
            // ignore
          }
          this._createAndBindSocket(0);
          return;
        }

        this.log(
          "error",
          `Failed to bind UDP source port ${port} (${err.code}). ` +
            `UDP feedback will not work until this port is free. ` +
            `Another instance of this module, the standalone test tool, or ` +
            `another app may already be bound to it.`
        );
        this.instance.updateStatus("error", `UDP bind failed: ${err.message}`);
        return;
      }

      this.log("error", `UDP socket error: ${err.message}`);
    });

    socket.on("message", (msg, rinfo) => this._handleMessage(msg, rinfo));

    socket.on("listening", () => {
      this.bound = true;
      const addr = socket.address();
      this.log(
        "info",
        `UDP feedback socket bound to local port ${addr.port}, talking to ${this.host}:${this.udpPort}`
      );

      // Resubscribe to anything we already know about (e.g. after a
      // reconnect), then start the keepalive timer.
      if (this.controllers.size > 0) {
        this.subscribeAll();
      }

      this._startResubscribeTimer();
    });

    this.socket = socket;
    this.socket.bind(port);
  }

  _startResubscribeTimer() {
    this._stopResubscribeTimer();
    this.resubscribeTimer = setInterval(() => {
      if (this.controllers.size > 0) {
        this.subscribeAll();
      }
    }, this.resubscribeIntervalMs);
  }

  _stopResubscribeTimer() {
    if (this.resubscribeTimer) {
      clearInterval(this.resubscribeTimer);
      this.resubscribeTimer = null;
    }
  }

  /**
   * Register a controller number for UDP push feedback. Safe to call
   * repeatedly; subscribing again just refreshes the DSP-side subscription.
   * @param {number} index - controller number
   */
  addController(index) {
    index = Number(index);
    if (!Number.isFinite(index)) return;

    const isNew = !this.controllers.has(index);
    this.controllers.add(index);

    if (!isNew) {
      // Already subscribed; the keepalive timer already refreshes it
      // periodically. Without this check, every call here (e.g. a button
      // press referencing an already-subscribed control) resent a
      // subscribe frame regardless.
      return;
    }

    if (this.bound) {
      // Subscribe immediately so we don't wait for the next keepalive tick,
      // especially useful for the initial snapshot value.
      this._sendSubscribeFrame([index]);
    } else {
      this.log(
        "debug",
        `Queued controller ${index} for subscription once UDP socket is bound`
      );
    }
  }

  removeController(index) {
    this.controllers.delete(Number(index));
  }

  /**
   * Resubscribe to every known controller in a single frame. Used both as
   * the periodic keepalive (Symetrix expects subscriptions to be refreshed
   * roughly every 0.6-2s or they expire) and right after (re)binding.
   */
  subscribeAll() {
    if (this.controllers.size === 0) return;
    const indices = Array.from(this.controllers);
    for (let i = 0; i < indices.length; i += MAX_RECORDS_PER_FRAME) {
      this._sendSubscribeFrame(indices.slice(i, i + MAX_RECORDS_PER_FRAME));
    }
  }

  _sendSubscribeFrame(indices) {
    if (!this.socket || !this.bound || indices.length === 0) return;

    const buf = Buffer.alloc(HEADER_SIZE + indices.length * RECORD_SIZE);

    buf.writeUInt32BE(MSG_TYPE_SUBSCRIBE_FRAME, 0);
    buf.writeUInt32BE(SUB_SUBSCRIBE_FRAME, 4);
    buf.writeUInt32BE(indices.length, 8);
    buf.writeUInt32BE(0, 12); // reserved

    indices.forEach((index, i) => {
      const offset = HEADER_SIZE + i * RECORD_SIZE;
      buf.writeUInt32BE(TAG_SUBSCRIBE, offset);
      buf.writeUInt32BE(this.periodMs, offset + 4);
      buf.writeUInt32BE(index, offset + 8);
      buf.writeUInt32BE(0, offset + 12); // value, unused on subscribe
    });

    this.socket.send(buf, this.udpPort, this.host, (err) => {
      if (err) {
        this.log("error", `Failed to send UDP subscribe frame: ${err.message}`);
      }
    });
  }

  _handleMessage(msg, rinfo) {
    if (msg.length < HEADER_SIZE) {
      this.log("debug", `Ignoring undersized UDP frame from ${rinfo.address}:${rinfo.port}`);
      return;
    }

    const recordCount = msg.readUInt32BE(8);
    const expectedLength = HEADER_SIZE + recordCount * RECORD_SIZE;

    if (msg.length < expectedLength) {
      this.log(
        "debug",
        `UDP frame shorter (${msg.length}) than record_count implies (${expectedLength}), parsing what's present`
      );
    }

    const availableRecords = Math.min(
      recordCount,
      Math.floor((msg.length - HEADER_SIZE) / RECORD_SIZE)
    );

    for (let i = 0; i < availableRecords; i++) {
      const offset = HEADER_SIZE + i * RECORD_SIZE;
      const tag = msg.readUInt32BE(offset);

      if (tag !== TAG_PUSH) continue;

      const index = msg.readUInt32BE(offset + 8);
      const value = msg.readUInt32BE(offset + 12);

      if (typeof this.instance.setControlNumberVariable === "function") {
        this.instance.setControlNumberVariable(index, value);
      }
    }
  }

  /**
   * Stop the resubscribe timer and close the socket. Safe to call multiple
   * times.
   */
  stop() {
    this.destroyed = true;
    this._stopResubscribeTimer();

    if (this.socket) {
      try {
        this.socket.close();
      } catch (e) {
        // already closed, ignore
      }
      this.socket = null;
    }

    this.bound = false;
  }
}

module.exports = SymetrixUdpFeedback;
