// Quick sanity check of the UDP frame build/parse logic, no real DSP needed.
// Run with: node test-udp-feedback.js
const assert = require("assert");
const dgram = require("dgram");
const SymetrixUdpFeedback = require("./udp-feedback");

async function main() {
  const receivedUpdates = [];

  const fakeInstance = {
    log: (level, msg) => console.log(`[${level}] ${msg}`),
    updateStatus: () => {},
    setControlNumberVariable: (index, value) => {
      receivedUpdates.push({ index, value });
    },
  };

  // Stand in for the "DSP": a UDP server that, on receiving a subscribe
  // frame, replies with a push frame carrying the same controllers with a
  // fixed test value.
  const fakeDsp = dgram.createSocket("udp4");
  const fakeDspPort = 49184 + 1000; // avoid clashing with a real DSP on this host

  fakeDsp.on("message", (msg, rinfo) => {
    const recordCount = msg.readUInt32BE(8);
    const reply = Buffer.alloc(16 + recordCount * 16);
    reply.writeUInt32BE(0x00000200, 0);
    reply.writeUInt32BE(0x00000020, 4);
    reply.writeUInt32BE(recordCount, 8);
    reply.writeUInt32BE(0, 12);

    for (let i = 0; i < recordCount; i++) {
      const offset = 16 + i * 16;
      const index = msg.readUInt32BE(offset + 8);
      reply.writeUInt32BE(0x00010002, offset); // push tag
      reply.writeUInt32BE(0, offset + 4);
      reply.writeUInt32BE(index, offset + 8);
      reply.writeUInt32BE(12345, offset + 12); // test value
    }

    fakeDsp.send(reply, rinfo.port, rinfo.address);
  });

  await new Promise((resolve) => fakeDsp.bind(fakeDspPort, resolve));

  const client = new SymetrixUdpFeedback(fakeInstance, {
    host: "127.0.0.1",
    udpPort: fakeDspPort,
    sourcePort: 0, // let OS pick a free port for this test run
    periodMs: 100,
    resubscribeIntervalMs: 60000, // don't let the keepalive interfere with the test
  });

  client.start();

  await new Promise((resolve) => setTimeout(resolve, 200));

  client.addController(5);
  client.addController(12);

  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.strictEqual(receivedUpdates.length, 2, "expected two push updates");
  assert.deepStrictEqual(
    receivedUpdates.map((u) => u.index).sort((a, b) => a - b),
    [5, 12]
  );
  receivedUpdates.forEach((u) => assert.strictEqual(u.value, 12345));

  console.log("PASS: subscribe -> push round trip works as expected");

  client.stop();
  fakeDsp.close();
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
