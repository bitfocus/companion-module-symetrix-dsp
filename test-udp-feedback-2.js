// Additional checks: keepalive resubscribe timer fires, and bind-conflict
// on the strict source port is reported rather than silently swallowed.
const assert = require("assert");
const dgram = require("dgram");
const SymetrixUdpFeedback = require("./udp-feedback");

async function testKeepalive() {
  let subscribeFrameCount = 0;
  const fakeDsp = dgram.createSocket("udp4");
  const fakeDspPort = 49184 + 1001;

  fakeDsp.on("message", () => {
    subscribeFrameCount++;
  });

  await new Promise((resolve) => fakeDsp.bind(fakeDspPort, resolve));

  const fakeInstance = {
    log: () => {},
    updateStatus: () => {},
    setControlNumberVariable: () => {},
  };

  const client = new SymetrixUdpFeedback(fakeInstance, {
    host: "127.0.0.1",
    udpPort: fakeDspPort,
    sourcePort: 0,
    resubscribeIntervalMs: 150,
  });

  client.start();
  await new Promise((r) => setTimeout(r, 100));
  client.addController(1); // triggers 1 immediate subscribe frame

  await new Promise((r) => setTimeout(r, 500)); // ~3 keepalive ticks expected

  client.stop();
  fakeDsp.close();

  // 1 immediate + at least 2 keepalive resends in ~500ms at 150ms interval
  assert.ok(
    subscribeFrameCount >= 3,
    `expected >=3 subscribe frames from keepalive, got ${subscribeFrameCount}`
  );
  console.log(`PASS: keepalive resubscribe fired ${subscribeFrameCount} times`);
}

async function testBindConflictIsReported() {
  // Occupy a fixed port first, then try to bind the client to the same one
  // without ephemeral fallback allowed -> should report an error status,
  // not silently succeed on a different port.
  const occupier = dgram.createSocket("udp4");
  const fixedPort = 49152 + 500;
  await new Promise((resolve) => occupier.bind(fixedPort, resolve));

  let reportedError = false;
  const fakeInstance = {
    log: (level) => {
      if (level === "error") reportedError = true;
    },
    updateStatus: (status) => {
      if (status === "error") reportedError = true;
    },
    setControlNumberVariable: () => {},
  };

  const client = new SymetrixUdpFeedback(fakeInstance, {
    host: "127.0.0.1",
    udpPort: 49184,
    sourcePort: fixedPort,
    allowEphemeralFallback: false,
  });

  client.start();
  await new Promise((r) => setTimeout(r, 200));

  client.stop();
  occupier.close();

  assert.ok(reportedError, "expected bind conflict to be reported as an error");
  console.log("PASS: bind conflict on strict source port is reported, not swallowed");
}

async function main() {
  await testKeepalive();
  await testBindConflictIsReported();
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
