import { concatUint8Array, containsBytes, compareStringToBytes, runWithTimeout } from "./utils"
import { createLogger } from "./logger"
import { toXml, xmlParser } from "./xml"

const logger = createLogger("firehose")

const MAX_UINT32 = 0xffffffffn;

/**
 * @param {string} valuePart
 * @returns {string | null}
 */
function parseUint32Serial(valuePart) {
  /** @type {bigint | null} */
  let value = null;

  const decAndHexMatch = valuePart.match(/^(\d+)\s*\(\s*0x([0-9a-f]+)\s*\)$/i);
  if (decAndHexMatch) {
    const dec = BigInt(decAndHexMatch[1]);
    const hex = BigInt(`0x${decAndHexMatch[2]}`);
    if (dec <= MAX_UINT32 && hex <= MAX_UINT32 && dec === hex) {
      value = dec;
    }
  } else {
    const hexOnlyMatch = valuePart.match(/^0x([0-9a-f]+)$/i);
    if (hexOnlyMatch) {
      const hex = BigInt(`0x${hexOnlyMatch[1]}`);
      if (hex <= MAX_UINT32) {
        value = hex;
      }
    } else {
      const decOnlyMatch = valuePart.match(/^(\d+)$/);
      if (decOnlyMatch) {
        const dec = BigInt(decOnlyMatch[1]);
        if (dec <= MAX_UINT32) {
          value = dec;
        }
      }
    }
  }

  if (value === null) {
    return null;
  }
  return `0x${Number(value).toString(16).padStart(8, "0")}`;
}

/**
 * @param {string[]} logs
 * @returns {{ serial: string | null, supportedFunctions: string[] | null }}
 */
export function parseConfigureLogs(logs) {
  /** @type {string | null} */
  let serial = null;
  /** @type {string[] | null} */
  let supportedFunctions = null;

  let inSupportedFunctions = false;
  /** @type {number | null} */
  let expectedStartCount = null;
  /** @type {string[]} */
  let collectedFunctions = [];

  for (const rawLine of logs) {
    const line = rawLine.trim().replace(/^(?:INFO|ERROR):\s*/i, "").trim();

    const startMatch = line.match(/^Supported Functions(?:\s*\((\d+)\))?\s*:$/i);
    if (startMatch) {
      inSupportedFunctions = true;
      expectedStartCount = startMatch[1] !== undefined ? Number(startMatch[1]) : null;
      collectedFunctions = [];
      continue;
    }

    const serialMatch = line.match(/^Chip serial num:\s*(.+)$/i);
    if (serialMatch) {
      const parsed = parseUint32Serial(serialMatch[1].trim());
      if (parsed !== null) {
        serial = parsed;
      }
      continue;
    }

    if (inSupportedFunctions) {
      const endMatch = line.match(/^End of supported functions(?:\s+(\d+))?$/i);
      if (endMatch) {
        const expectedEndCount = endMatch[1] !== undefined ? Number(endMatch[1]) : null;
        const countValid =
          collectedFunctions.length > 0 &&
          (expectedStartCount === null || expectedStartCount === collectedFunctions.length) &&
          (expectedEndCount === null || expectedEndCount === collectedFunctions.length);
        if (countValid) {
          supportedFunctions = collectedFunctions;
        }
        inSupportedFunctions = false;
        expectedStartCount = null;
        collectedFunctions = [];
        continue;
      }

      if (line.length > 0) {
        collectedFunctions.push(line.toLowerCase());
      }
    }
  }

  return { serial, supportedFunctions };
}

/**
 * @param {bigint} remainingBytes
 * @param {number} maxPayloadSize
 * @returns {{ chunkSize: number, nextRemainingBytes: bigint }}
 */
export function stepEraseChunk(remainingBytes, maxPayloadSize) {
  const maxPayload = BigInt(maxPayloadSize);
  const chunkSize = remainingBytes < maxPayload ? Number(remainingBytes) : maxPayloadSize;
  return {
    chunkSize,
    nextRemainingBytes: remainingBytes - BigInt(chunkSize),
  };
}


/**
 * Progress callback
 *
 * @callback progressCallback
 * @param {number} progress
 * @returns {void}
 */


class response {
  /**
   * @param {boolean} resp
   * @param {Uint8Array} data
   * @param {string|undefined} [error]
   * @param {string[]|undefined} [log]
   */
  constructor(resp, data, error, log) {
    this.resp = resp;
    this.data = data;
    this.error = error;
    this.log = log;
  }
}


class cfg {
  constructor() {
    this.ZLPAwareHost = 1;
    this.SkipStorageInit = 0;
    this.SkipWrite = 0;
    this.MaxPayloadSizeToTargetInBytes = 1048576;
    this.MaxPayloadSizeFromTargetInBytes = 4096;
    this.MaxXMLSizeInBytes = 4096;
    this.bit64 = true;
    this.SECTOR_SIZE_IN_BYTES = 4096;
    this.MemoryName = "UFS";
    this.maxlun = 6;
    this.FastErase = true;
  }
}

export class Firehose {
  /**
   * @param {usbClass} cdc
   */
  constructor(cdc) {
    this.cdc = cdc;
    this.xml = new xmlParser();
    this.cfg = new cfg();
    /** @type {number[]} */
    this.luns = [];
    /** @type {string} */
    this.serial = "";
    /** @type {string[]} */
    this.supportedFunctions = [];
  }

  /**
   * @param {string} command
   * @param {boolean} [wait=true]
   * @returns {Promise<response>}
   */
  async xmlSend(command, wait = true) {
    // FIXME: warn if command is shortened
    const dataToSend = new TextEncoder().encode(command).slice(0, this.cfg.MaxXMLSizeInBytes);
    try {
      await runWithTimeout(this.cdc.write(dataToSend, wait), 1000);
    } catch (e) {
      throw "Firehose - Timed out while sending command";
    }

    const rData = await this.waitForData();
    const resp = this.xml.getResponse(rData);
    const log = this.xml.getLog(rData);
    this.#printLogMessages(log);
    const status = !("value" in resp) || resp.value === "ACK" || resp.value === "true";
    if ("rawmode" in resp) {
      if (resp.rawmode === "false") {
        return new response(status, rData, "", log)
      }
    } else {
      if (status) {
        if (containsBytes("log value=", rData)) {
          return new response(status, rData, "", log);
        }
        return new response(status, rData);
      }
    }
    return new response(true, rData);
  }

  /**
   * Prints log messages from the device using appropriate log levels
   * @param {string[]} logs - Array of log messages
   * @private
   */
  #printLogMessages(logs) {
    for (const log of logs) logger.deviceMessage(log);
  }

  /**
   * @returns {Promise<boolean>}
   */
  async configure() {
    const connectCmd = toXml("configure", {
      MemoryName: this.cfg.MemoryName,
      Verbose: 0,
      AlwaysValidate: 0,
      MaxDigestTableSizeInBytes: 2048,
      MaxPayloadSizeToTargetInBytes: this.cfg.MaxPayloadSizeToTargetInBytes,
      ZLPAwareHost: this.cfg.ZLPAwareHost,
      SkipStorageInit: this.cfg.SkipStorageInit,
      SkipWrite: this.cfg.SkipWrite,
    });
    await this.cdc.write(new TextEncoder().encode(connectCmd), false);
    let data = await this.waitForData();
    let response = this.xml.getResponse(data);
    const log = [...this.xml.getLog(data)];
    if (!("MemoryName" in response)) {
      // not reached handler yet
      data = await this.waitForData();
      response = this.xml.getResponse(data);
      log.push(...this.xml.getLog(data));
    }
    if (response.value !== "ACK") {
      throw new Error("Negative response");
    }
    this.#printLogMessages(log);
    if (!log.find((message) => message.includes("Calling handler for configure"))) {
      throw new Error("Failed to configure: handler not called");
    }
    if (!log.find((message) => message.includes("Storage type set to value UFS"))) {
      throw new Error("Failed to configure: storage type not set");
    }
    const { serial, supportedFunctions } = parseConfigureLogs(log);
    if (serial !== null) {
      this.serial = serial;
    }
    if (supportedFunctions !== null) {
      this.supportedFunctions = supportedFunctions;
      if (supportedFunctions.includes("erase")) {
        this.cfg.FastErase = true;
      } else if (supportedFunctions.includes("program")) {
        this.cfg.FastErase = false;
      }
    }
    this.luns = Array.from({ length: this.cfg.maxlun }, (x, i) => i);
    return true;
  }

  /**
   * @param {number} physicalPartitionNumber
   * @param {bigint} startSector
   * @param {number} numPartitionSectors
   * @returns {Promise<Uint8Array>}
   */
  async cmdReadBuffer(physicalPartitionNumber, startSector, numPartitionSectors) {
    await this.cdc.write(new TextEncoder().encode(toXml("read", {
      SECTOR_SIZE_IN_BYTES: this.cfg.SECTOR_SIZE_IN_BYTES,
      num_partition_sectors: numPartitionSectors,
      physical_partition_number: physicalPartitionNumber,
      start_sector: startSector,
    })));

    let data = await this.waitForData(1);
    let rsp = this.xml.getResponse(data);
    this.#printLogMessages(this.xml.getLog(data));

    if (rsp.value !== "ACK") {
      throw new Error("Failed to read buffer: negative response code");
    }
    if (rsp.rawmode !== "true") {
      throw new Error("Failed to read buffer: wrong mode");
    }

    let buffer;
    try {
      buffer = await runWithTimeout(this.cdc.read(this.cfg.SECTOR_SIZE_IN_BYTES * numPartitionSectors), 2000);
    } catch {
      throw new Error("Failed to read buffer: timed out");
    }

    data = await this.waitForData();
    rsp = this.xml.getResponse(data);
    this.#printLogMessages(this.xml.getLog(data));

    if (rsp.value !== "ACK") {
      logger.error("Negative response code", rsp);
      throw new Error("Failed to read buffer: negative response code")
    }

    return buffer;
  }

  /**
   * @param {number} [retries]
   * @returns {Promise<Uint8Array>}
   */
  async waitForData(retries = 3) {
    let tmp = new Uint8Array();
    let timeout = 0;
    while (!containsBytes("<response", tmp)) {
      const res = await runWithTimeout(this.cdc.read(), 1000).catch(() => new Uint8Array());
      if (compareStringToBytes("", res)) {
        timeout += 1;
        if (timeout > retries) break;
        continue;
      }
      timeout = 0;
      tmp = concatUint8Array([tmp, res]);
    }
    return tmp;
  }

  /**
   * @param {number} physicalPartitionNumber
   * @param {bigint} startSector
   * @param {Blob} blob
   * @param {progressCallback|undefined} [onProgress] - Returns number of bytes written
   * @returns {Promise<boolean>}
   */
  async cmdProgram(physicalPartitionNumber, startSector, blob, onProgress = undefined) {
    const total = blob.size;

    const numPartitionSectors = Math.ceil(total / this.cfg.SECTOR_SIZE_IN_BYTES);
    logger.debug(`Starting program on LUN ${physicalPartitionNumber} at ${startSector} - ${BigInt(startSector) + BigInt(numPartitionSectors - 1)} (${numPartitionSectors})`);
    const rsp = await this.xmlSend(toXml("program", {
      SECTOR_SIZE_IN_BYTES: this.cfg.SECTOR_SIZE_IN_BYTES,
      num_partition_sectors: numPartitionSectors,
      physical_partition_number: physicalPartitionNumber,
      start_sector: startSector,
    }));
    if (!rsp.resp) {
      logger.error("Failed to program");
      return false;
    }

    let i = 0;
    let offset = 0;
    let bytesToWrite = total;

    while (bytesToWrite > 0) {
      const wlen = Math.min(bytesToWrite, this.cfg.MaxPayloadSizeToTargetInBytes);
      let wdata = new Uint8Array(await blob.slice(offset, offset + wlen).arrayBuffer());
      if (wlen % this.cfg.SECTOR_SIZE_IN_BYTES !== 0) {
        const fillLen = (Math.floor(wlen / this.cfg.SECTOR_SIZE_IN_BYTES) + 1) * this.cfg.SECTOR_SIZE_IN_BYTES;
        const fillArray = new Uint8Array(fillLen - wlen).fill(0x00);
        wdata = concatUint8Array([wdata, fillArray]);
      }
      await this.cdc.write(wdata);
      await this.cdc.write(new Uint8Array(0));
      offset += wlen;
      bytesToWrite -= wlen;

      if (i % 10 === 0) {
        onProgress?.(offset);
      }
      i += 1;
    }
    onProgress?.(total);

    const wd = await this.waitForData();
    const response = this.xml.getResponse(wd);
    this.#printLogMessages(this.xml.getLog(wd));

    if (!("value" in response)){
      logger.error("Failed to program: no return value");
      return false;
    }
    if (response.value !== "ACK") {
      logger.error("Failed to program: negative response");
      return false;
    }
    return true;
  }

  /**
   * @param {number} physicalPartitionNumber
   * @param {bigint} startSector
   * @param {number | bigint} numPartitionSectors
   * @returns {Promise<boolean>}
   */
  async cmdErase(physicalPartitionNumber, startSector, numPartitionSectors) {
    const attributes = {
      SECTOR_SIZE_IN_BYTES: this.cfg.SECTOR_SIZE_IN_BYTES,
      num_partition_sectors: numPartitionSectors,
      physical_partition_number: physicalPartitionNumber,
      start_sector: startSector,
    };
    if (this.cfg.FastErase) {
      const rsp = await this.xmlSend(toXml("erase", attributes));
      const resp = this.xml.getResponse(rsp.data);
      if (!("value" in resp)) throw "Failed to erase: no return value";
      if (resp.value !== "ACK") throw "Failed to erase: NAK";
      return true;
    }
    const rsp = await this.xmlSend(toXml("program", attributes));
    const resp = this.xml.getResponse(rsp.data);
    if (!("value" in resp)) throw "Failed to erase: no return value";
    if (!rsp.resp || resp.value !== "ACK") throw "Failed to erase: NAK";

    let bytesToWrite = BigInt(this.cfg.SECTOR_SIZE_IN_BYTES) * BigInt(numPartitionSectors);
    const empty = new Uint8Array(this.cfg.MaxPayloadSizeToTargetInBytes).fill(0);

    while (bytesToWrite > 0n) {
      const { chunkSize, nextRemainingBytes } = stepEraseChunk(bytesToWrite, this.cfg.MaxPayloadSizeToTargetInBytes);
      await this.cdc.write(empty.slice(0, chunkSize));
      bytesToWrite = nextRemainingBytes;
      await this.cdc.write(new Uint8Array(0));
    }

    const res = await this.waitForData();
    const response = this.xml.getResponse(res);
    this.#printLogMessages(this.xml.getLog(res));

    if ("value" in response) {
      if (response.value !== "ACK") {
        throw "Failed to erase: NAK";
      }
    } else {
      throw "Failed to erase no return value";
    }
    return true;
  }

  /**
   * @param {number} lun
   * @returns {Promise<boolean>}
   */
  async cmdSetBootLunId(lun) {
    const val = await this.xmlSend(toXml("setbootablestoragedrive", { value: lun }));
    if (val.resp) {
      logger.info(`Successfully set bootID to lun ${lun}`);
      return true;
    }
    throw `Failed to set boot lun ${lun}`;
  }

  /**
   * @returns {Promise<boolean>}
   */
  async cmdReset() {
    const val = await this.xmlSend(toXml("power", { value: "reset" }));
    if (val.resp) {
      logger.info("Reset succeeded");
      // Drain log buffer
      try {
        const rData = await this.waitForData();
        this.#printLogMessages(this.xml.getLog(rData));
      } catch {
        // Ignore any errors
      }
      return true;
    }
    throw "Reset failed";
  }

  /**
   * @returns {Promise<string[]>}
   */
  async cmdGetStorageInfo() {
    const resp = await this.xmlSend(toXml("getstorageinfo", { physical_partition_number: 0 }));
    if (!resp.resp || !resp.log) throw new Error("Failed to get storage info", { cause: resp.error });
    return resp.log;
  }

  async cmdDeviceType() {
    const resp = await this.xmlSend(toXml("devicetype"));
    try {
      const dt = this.xml.getResponse(resp.data).DeviceType;
      return dt;
    } catch (err) {
      throw new Error("Failed to get device type", { cause: err });
    }
  }

  /**
   * @param {number} lun
   * @param {number} grow_last_partition
   * @returns {Promise<void>}
   */
  async cmdFixGpt(lun, grow_last_partition) {
    const val = await this.xmlSend(toXml("fixgpt", { lun, grow_last_partition }));
    if (!val.resp) {
      throw "Firehose - Failed to fix gpt";
    }
  }

  flushDeviceMessages() {
    logger.flushDeviceMessages()
  }
}
