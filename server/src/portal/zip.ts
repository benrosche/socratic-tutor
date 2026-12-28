/**
 * A minimal ZIP writer for bulk downloads. Files are stored uncompressed, which
 * for a class worth of small text files is not worth a dependency to improve.
 */
import zlib from 'node:zlib';

export function zip(files: { name: string; data: Buffer }[]): Buffer {
    const parts: Buffer[] = [];
    const directory: Buffer[] = [];
    let offset = 0;

    for (const { name, data } of files) {
        const nameBytes = Buffer.from(name, 'utf8');

        // The fields shared by the local header and the central directory entry.
        const common = Buffer.alloc(26);
        common.writeUInt16LE(20, 0);                    // version needed
        common.writeUInt16LE(0x0800, 2);                // names are UTF-8
        common.writeUInt16LE(0, 4);                     // stored, not compressed
        common.writeUInt16LE(0, 6);                     // time
        common.writeUInt16LE(0x21, 8);                  // date: 1980-01-01
        common.writeUInt32LE(zlib.crc32(data), 10);
        common.writeUInt32LE(data.length, 14);
        common.writeUInt32LE(data.length, 18);
        common.writeUInt16LE(nameBytes.length, 22);

        const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, nameBytes, data]);

        const tail = Buffer.alloc(14);
        tail.writeUInt32LE(offset, 10);
        directory.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, nameBytes]));

        parts.push(local);
        offset += local.length;
    }

    const central = Buffer.concat(directory);
    const end = Buffer.alloc(22);
    end.write('PK\x05\x06', 0, 'latin1');
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(central.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, central, end]);
}
