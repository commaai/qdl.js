import { describe, expect, test } from "bun:test";

import { Firehose, parseConfigureLogs, stepEraseChunk } from "./firehose";
import { qdlDevice } from "./qdl";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ISSUE_94_FUNCTIONS = [
  "program",
  "read",
  "nop",
  "patch",
  "configure",
  "setbootablestoragedrive",
  "erase",
  "power",
  "firmwarewrite",
  "getstorageinfo",
  "benchmark",
  "peek",
  "poke",
  "emmc",
  "ufs",
  "fixgpt",
];

const ISSUE_94_LOGS = [
  "Calling handler for configure",
  "Storage type set to value UFS",
  "Chip serial num: 3595145395 (0xd64990b3)",
  "Supported Functions (16):",
  ...ISSUE_94_FUNCTIONS,
  "End of supported functions 16",
];

const NO_ERASE_FUNCTIONS = [
  "program",
  "read",
  "nop",
  "configure",
  "power",
];

function buildXmlPacket(logs, responseAttrs) {
  const logDocs = logs
    .map((line) => `<?xml version="1.0" encoding="UTF-8" ?><data><log value="${line}" /></data>`)
    .join("");
  const attrs = Object.entries(responseAttrs)
    .map(([key, value]) => `${key}="${value}"`)
    .join(" ");
  const respDoc = `<?xml version="1.0" encoding="UTF-8" ?><data><response ${attrs} /></data>`;
  return encoder.encode(`${logDocs}${respDoc}`);
}

function createMockCdc(reads) {
  const queue = [...reads];
  const writes = [];
  return {
    connected: true,
    writes,
    connect() {
      this.connected = true;
      return Promise.resolve();
    },
    write(data) {
      writes.push(new Uint8Array(data));
      return Promise.resolve();
    },
    read() {
      return Promise.resolve(queue.shift() ?? new Uint8Array());
    },
  };
}

describe("parseConfigureLogs", () => {
  test("parses full issue #94 logs with INFO: prefixes", () => {
    const prefixedLogs = ISSUE_94_LOGS.map((line) => `INFO: ${line}`);
    const result = parseConfigureLogs(prefixedLogs);
    expect(result).toEqual({
      serial: "0xd64990b3",
      supportedFunctions: ISSUE_94_FUNCTIONS,
    });
  });

  test("parses full issue #94 logs without prefixes", () => {
    const result = parseConfigureLogs(ISSUE_94_LOGS);
    expect(result).toEqual({
      serial: "0xd64990b3",
      supportedFunctions: ISSUE_94_FUNCTIONS,
    });
  });

  test("parses supported serial formats", () => {
    expect(parseConfigureLogs(["Chip serial num: 3595145395 (0xd64990b3)"]).serial).toBe("0xd64990b3");
    expect(parseConfigureLogs(["Chip serial num: 0x12AB"]).serial).toBe("0x000012ab");
    expect(parseConfigureLogs(["Chip serial num: 4660"]).serial).toBe("0x00001234");
    expect(parseConfigureLogs(["Chip serial num: 0"]).serial).toBe("0x00000000");
  });

  test("rejects invalid and malformed serials", () => {
    expect(parseConfigureLogs(["Chip serial num: 123 (0xd64990b3)"]).serial).toBeNull();
    expect(parseConfigureLogs(["Chip serial num: 4294967296"]).serial).toBeNull();
    expect(parseConfigureLogs(["Chip serial num: 0x100000000"]).serial).toBeNull();
    expect(parseConfigureLogs(["Chip serial num: not-a-serial"]).serial).toBeNull();
  });

  test("parses complete supported functions list without erase and with program", () => {
    const logs = [
      "Supported Functions (5):",
      ...NO_ERASE_FUNCTIONS,
      "End of supported functions 5",
    ];
    expect(parseConfigureLogs(logs).supportedFunctions).toEqual(NO_ERASE_FUNCTIONS);
  });

  test("returns null supportedFunctions when end marker is missing", () => {
    const logs = [
      "Supported Functions (2):",
      "program",
      "read",
    ];
    expect(parseConfigureLogs(logs).supportedFunctions).toBeNull();
  });

  test("returns null supportedFunctions on header or footer count mismatch", () => {
    const headerMismatch = [
      "Supported Functions (3):",
      "program",
      "read",
      "End of supported functions 2",
    ];
    const footerMismatch = [
      "Supported Functions (2):",
      "program",
      "read",
      "End of supported functions 3",
    ];
    expect(parseConfigureLogs(headerMismatch).supportedFunctions).toBeNull();
    expect(parseConfigureLogs(footerMismatch).supportedFunctions).toBeNull();
  });

  test("returns null supportedFunctions for empty list", () => {
    const logs = [
      "Supported Functions (0):",
      "End of supported functions 0",
    ];
    expect(parseConfigureLogs(logs).supportedFunctions).toBeNull();
  });

  test("returns null supportedFunctions when block is absent", () => {
    const logs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
    ];
    expect(parseConfigureLogs(logs).supportedFunctions).toBeNull();
  });
});

describe("Firehose.configure", () => {
  test("single-read configure with erase supported keeps FastErase true", async () => {
    const cdc = createMockCdc([
      buildXmlPacket(
        ISSUE_94_LOGS.map((line) => `INFO: ${line}`),
        { value: "ACK", MemoryName: "UFS" },
      ),
    ]);
    const firehose = new Firehose(cdc);

    expect(await firehose.configure()).toBe(true);
    expect(firehose.serial).toBe("0xd64990b3");
    expect(firehose.supportedFunctions).toEqual(ISSUE_94_FUNCTIONS);
    expect(firehose.cfg.FastErase).toBe(true);
  });

  test("single-read configure without erase and with program sets FastErase false", async () => {
    const logs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
      "INFO: Chip serial num: 3595145395 (0xd64990b3)",
      "INFO: Supported Functions (5):",
      ...NO_ERASE_FUNCTIONS.map((fn) => `INFO: ${fn}`),
      "INFO: End of supported functions 5",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(logs, { value: "ACK", MemoryName: "UFS" }),
    ]);
    const firehose = new Firehose(cdc);

    expect(await firehose.configure()).toBe(true);
    expect(firehose.serial).toBe("0xd64990b3");
    expect(firehose.supportedFunctions).toEqual(NO_ERASE_FUNCTIONS);
    expect(firehose.cfg.FastErase).toBe(false);
  });

  test("split-response configure preserves read 1 metadata", async () => {
    const read1Logs = [
      "INFO: Chip serial num: 3595145395 (0xd64990b3)",
      "INFO: Supported Functions (5):",
      ...NO_ERASE_FUNCTIONS.map((fn) => `INFO: ${fn}`),
      "INFO: End of supported functions 5",
    ];
    const read2Logs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(read1Logs, { value: "ACK" }),
      buildXmlPacket(read2Logs, { value: "ACK", MemoryName: "UFS" }),
    ]);
    const firehose = new Firehose(cdc);

    expect(await firehose.configure()).toBe(true);
    expect(firehose.serial).toBe("0xd64990b3");
    expect(firehose.supportedFunctions).toEqual(NO_ERASE_FUNCTIONS);
    expect(firehose.cfg.FastErase).toBe(false);
  });

  test("missing Supported Functions logs preserve FastErase true and empty supportedFunctions", async () => {
    const logs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(logs, { value: "ACK", MemoryName: "UFS" }),
    ]);
    const firehose = new Firehose(cdc);

    expect(await firehose.configure()).toBe(true);
    expect(firehose.supportedFunctions).toEqual([]);
    expect(firehose.cfg.FastErase).toBe(true);
  });

  test("truncated Supported Functions logs preserve FastErase true and empty supportedFunctions", async () => {
    const logs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
      "INFO: Supported Functions (2):",
      "INFO: program",
      "INFO: read",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(logs, { value: "ACK", MemoryName: "UFS" }),
    ]);
    const firehose = new Firehose(cdc);

    expect(await firehose.configure()).toBe(true);
    expect(firehose.supportedFunctions).toEqual([]);
    expect(firehose.cfg.FastErase).toBe(true);
  });

  test("complete Supported Functions list without erase or program preserves FastErase true", async () => {
    const functionsWithoutEraseOrProgram = ["read", "nop", "configure"];
    const logs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
      "INFO: Supported Functions (3):",
      ...functionsWithoutEraseOrProgram.map((fn) => `INFO: ${fn}`),
      "INFO: End of supported functions 3",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(logs, { value: "ACK", MemoryName: "UFS" }),
    ]);
    const firehose = new Firehose(cdc);

    expect(await firehose.configure()).toBe(true);
    expect(firehose.supportedFunctions).toEqual(functionsWithoutEraseOrProgram);
    expect(firehose.cfg.FastErase).toBe(true);
  });
});

describe("Firehose.cmdErase", () => {
  test("sends <erase> XML when erase is supported", async () => {
    const cdc = createMockCdc([
      buildXmlPacket(
        ISSUE_94_LOGS.map((line) => `INFO: ${line}`),
        { value: "ACK", MemoryName: "UFS" },
      ),
      buildXmlPacket([], { value: "ACK" }),
    ]);
    const firehose = new Firehose(cdc);
    await firehose.configure();

    expect(await firehose.cmdErase(0, 10n, 2n)).toBe(true);
    expect(cdc.writes.length).toBe(2);
    const eraseXml = decoder.decode(cdc.writes[1]);
    expect(eraseXml).toBe(
      `<?xml version="1.0" ?><data><erase SECTOR_SIZE_IN_BYTES="4096" num_partition_sectors="2" physical_partition_number="0" start_sector="10" /></data>`,
    );
  });

  test("falls back to <program> with zero-filled bytes and ZLP for bigint sector count", async () => {
    const configureLogs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
      "INFO: Supported Functions (5):",
      ...NO_ERASE_FUNCTIONS.map((fn) => `INFO: ${fn}`),
      "INFO: End of supported functions 5",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(configureLogs, { value: "ACK", MemoryName: "UFS" }),
      buildXmlPacket([], { value: "ACK", rawmode: "true" }),
      buildXmlPacket([], { value: "ACK", rawmode: "false" }),
    ]);
    const firehose = new Firehose(cdc);
    await firehose.configure();
    expect(firehose.cfg.FastErase).toBe(false);

    expect(await firehose.cmdErase(1, 20n, 2n)).toBe(true);
    expect(cdc.writes.length).toBe(4);

    const programXml = decoder.decode(cdc.writes[1]);
    expect(programXml).toBe(
      `<?xml version="1.0" ?><data><program SECTOR_SIZE_IN_BYTES="4096" num_partition_sectors="2" physical_partition_number="1" start_sector="20" /></data>`,
    );

    const payload = cdc.writes[2];
    expect(payload.length).toBe(8192);
    expect(payload.every((byte) => byte === 0x00)).toBe(true);

    const zlp = cdc.writes[3];
    expect(zlp.length).toBe(0);
  });

  test("writes multiple zero chunks with ZLP after each when bytesToWrite exceeds MaxPayloadSizeToTargetInBytes", async () => {
    const configureLogs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
      "INFO: Supported Functions (5):",
      ...NO_ERASE_FUNCTIONS.map((fn) => `INFO: ${fn}`),
      "INFO: End of supported functions 5",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(configureLogs, { value: "ACK", MemoryName: "UFS" }),
      buildXmlPacket([], { value: "ACK", rawmode: "true" }),
      buildXmlPacket([], { value: "ACK", rawmode: "false" }),
    ]);
    const firehose = new Firehose(cdc);
    await firehose.configure();
    firehose.cfg.MaxPayloadSizeToTargetInBytes = 4096;

    expect(await firehose.cmdErase(0, 10n, 2n)).toBe(true);
    expect(cdc.writes.length).toBe(6);

    const programXml = decoder.decode(cdc.writes[1]);
    expect(programXml).toContain("<program ");
    expect(programXml).not.toContain("<erase ");

    expect(cdc.writes[2].length).toBe(4096);
    expect(cdc.writes[2].every((byte) => byte === 0x00)).toBe(true);
    expect(cdc.writes[3].length).toBe(0);

    expect(cdc.writes[4].length).toBe(4096);
    expect(cdc.writes[4].every((byte) => byte === 0x00)).toBe(true);
    expect(cdc.writes[5].length).toBe(0);
  });

  test("propagates NAK error on initial <program> without writing zero payload chunks", async () => {
    const configureLogs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
      "INFO: Supported Functions (5):",
      ...NO_ERASE_FUNCTIONS.map((fn) => `INFO: ${fn}`),
      "INFO: End of supported functions 5",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(configureLogs, { value: "ACK", MemoryName: "UFS" }),
      buildXmlPacket([], { value: "NAK", rawmode: "false" }),
    ]);
    const firehose = new Firehose(cdc);
    await firehose.configure();

    await expect(firehose.cmdErase(0, 10n, 2n)).rejects.toBe("Failed to erase: NAK");
    expect(cdc.writes.length).toBe(2);
    expect(decoder.decode(cdc.writes[1])).toContain("<program ");
  });

  test("propagates NAK error when final response after zero writes returns NAK", async () => {
    const configureLogs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
      "INFO: Supported Functions (5):",
      ...NO_ERASE_FUNCTIONS.map((fn) => `INFO: ${fn}`),
      "INFO: End of supported functions 5",
    ];
    const cdc = createMockCdc([
      buildXmlPacket(configureLogs, { value: "ACK", MemoryName: "UFS" }),
      buildXmlPacket([], { value: "ACK", rawmode: "true" }),
      buildXmlPacket([], { value: "NAK" }),
    ]);
    const firehose = new Firehose(cdc);
    await firehose.configure();

    await expect(firehose.cmdErase(0, 10n, 2n)).rejects.toBe("Failed to erase: NAK");
    expect(cdc.writes.length).toBe(4);
    expect(cdc.writes[2].length).toBe(8192);
    expect(cdc.writes[3].length).toBe(0);
  });

  test("handles max uint64 bigint sector count with bounded chunk sizing", async () => {
    const configureLogs = [
      "INFO: Calling handler for configure",
      "INFO: Storage type set to value UFS",
      "INFO: Supported Functions (5):",
      ...NO_ERASE_FUNCTIONS.map((fn) => `INFO: ${fn}`),
      "INFO: End of supported functions 5",
    ];
    const maxUint64Sectors = 2n ** 64n - 1n;
    const sentinelError = new Error("stop after first zero payload chunk");
    const cdc = createMockCdc([
      buildXmlPacket(configureLogs, { value: "ACK", MemoryName: "UFS" }),
      buildXmlPacket([], { value: "ACK", rawmode: "true" }),
    ]);
    let nonEmptyPayloadWrites = 0;
    const baseWrite = cdc.write.bind(cdc);
    cdc.write = (data) => {
      // Write 0 is <configure>, write 1 is <program>, write 2 is first zero payload chunk, write 3 is ZLP, write 4 is second payload chunk
      if (cdc.writes.length >= 2 && data.length > 0) {
        nonEmptyPayloadWrites += 1;
        if (nonEmptyPayloadWrites === 2) {
          return Promise.reject(sentinelError);
        }
      }
      return baseWrite(data);
    };

    const firehose = new Firehose(cdc);
    await firehose.configure();
    expect(firehose.cfg.FastErase).toBe(false);

    await expect(firehose.cmdErase(0, 0n, maxUint64Sectors)).rejects.toBe(sentinelError);
    expect(cdc.writes.length).toBe(4);

    const programXml = decoder.decode(cdc.writes[1]);
    expect(programXml).toContain(`num_partition_sectors="18446744073709551615"`);

    const firstChunk = cdc.writes[2];
    expect(firstChunk.length).toBe(firehose.cfg.MaxPayloadSizeToTargetInBytes);
    expect(firstChunk.every((byte) => byte === 0x00)).toBe(true);
    expect(cdc.writes[3].length).toBe(0);
  });
});

describe("stepEraseChunk", () => {
  test("decrements max uint64 byte count with exact bigint arithmetic", () => {
    const totalBytes = 4096n * (2n ** 64n - 1n);
    const maxPayloadSize = 1048576;

    const { chunkSize, nextRemainingBytes } = stepEraseChunk(totalBytes, maxPayloadSize);

    expect(chunkSize).toBe(maxPayloadSize);
    expect(nextRemainingBytes).toBe(totalBytes - 1048576n);
    expect(nextRemainingBytes < totalBytes).toBe(true);
  });

  test("returns final partial remainder and reaches zero", () => {
    const { chunkSize, nextRemainingBytes } = stepEraseChunk(4096n, 1048576);

    expect(chunkSize).toBe(4096);
    expect(nextRemainingBytes).toBe(0n);
  });
});

describe("qdlDevice.connect serial exposure", () => {
  test("exposes firehose serial on Firehose-only connection", async () => {
    const cdc = createMockCdc([
      encoder.encode(`<?xml version="1.0" ?><data><response value="ACK" /></data>`),
      buildXmlPacket(
        ISSUE_94_LOGS.map((line) => `INFO: ${line}`),
        { value: "ACK", MemoryName: "UFS" },
      ),
    ]);
    const qdl = new qdlDevice(new ArrayBuffer(16));

    await qdl.connect(cdc);

    expect(qdl.mode).toBe("firehose");
    expect(qdl.sahara?.serial).toBe("");
    expect(qdl.firehose.serial).toBe("0xd64990b3");
    expect(qdl.serial).toBe("0xd64990b3");
  });

  test("preserves Sahara serial when present", async () => {
    const cdc = createMockCdc([
      encoder.encode(`<?xml version="1.0" ?><data><response value="ACK" /></data>`),
      buildXmlPacket(
        ISSUE_94_LOGS.map((line) => `INFO: ${line}`),
        { value: "ACK", MemoryName: "UFS" },
      ),
    ]);
    const qdl = new qdlDevice(new ArrayBuffer(16));

    await qdl.connect(cdc);
    qdl.sahara.serial = "0x11223344";

    expect(qdl.firehose.serial).toBe("0xd64990b3");
    expect(qdl.serial).toBe("0x11223344");
  });
});
