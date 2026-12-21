/*
  Grok CLI and Antigravity export OTLP logs as protobuf only. This reads just the
  log records, their time, event name and the wanted attributes, and returns them
  in the shape of OTLP/JSON. Everything else is skipped by its length, unread. Malformed input
  throws.
*/
const utf8 = new TextDecoder("utf-8", { fatal: true });

type Field = [id: number, value: number | Uint8Array];

function* fields(bytes: Uint8Array): Generator<Field> {
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++]!;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("Invalid protobuf integer");
  };
  const take = (size: number) => {
    if (size > bytes.length - offset) throw new Error("Truncated protobuf");
    return bytes.subarray(offset, offset += size);
  };
  while (offset < bytes.length) {
    const tag = varint();
    const id = Math.floor(tag / 8);
    const wire = tag % 8;
    if (!id) throw new Error("Invalid protobuf tag");
    if (wire === 0) yield [id, varint()];
    else if (wire === 1) yield [id, take(8)];
    else if (wire === 2) yield [id, take(varint())];
    else if (wire === 5) yield [id, take(4)];
    else throw new Error("Unsupported protobuf field");
  }
}

/** The length-delimited fields with this number: submessages and strings. */
function* all(bytes: Uint8Array, wanted: number): Generator<Uint8Array> {
  for (const [id, value] of fields(bytes)) if (id === wanted && value instanceof Uint8Array) yield value;
}

/** AnyValue. Only strings and whole numbers are ever read. */
function anyValue(bytes: Uint8Array) {
  for (const [id, value] of fields(bytes)) {
    if (id === 1 && value instanceof Uint8Array) return { stringValue: utf8.decode(value) };
    if (id === 3 && typeof value === "number") return { intValue: value };
  }
  return {};
}

function logRecord(bytes: Uint8Array, wanted: ReadonlySet<string>) {
  let timeUnixNano: string | undefined;
  let eventName: string | undefined;
  const attributes: { key: string; value: object }[] = [];
  for (const [id, value] of fields(bytes)) {
    if (!(value instanceof Uint8Array)) continue;
    if (id === 1 && value.length === 8) {
      timeUnixNano = String(new DataView(value.buffer, value.byteOffset, 8).getBigUint64(0, true));
    } else if (id === 12) {
      eventName = utf8.decode(value);
    } else if (id === 6) {
      // KeyValue: the value is decoded only once the key is known to be wanted.
      let key = "";
      for (const name of all(value, 1)) key = Buffer.from(name).toString("utf8");
      if (!wanted.has(key)) continue;
      for (const inner of all(value, 2)) attributes.push({ key, value: anyValue(inner) });
    }
  }
  return { timeUnixNano, eventName, attributes };
}

/** An ExportLogsServiceRequest, reduced to what the receiver reads. */
export function decodeLogs(body: Uint8Array, wanted: ReadonlySet<string>) {
  return {
    resourceLogs: [...all(body, 1)].map((resource) => ({
      scopeLogs: [...all(resource, 2)].map((scope) => ({
        logRecords: [...all(scope, 2)].map((record) => logRecord(record, wanted)),
      })),
    })),
  };
}
