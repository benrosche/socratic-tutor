/**
 * Where uploaded files live. Two operations and no knowledge of what a file is,
 * so moving from a folder (a Railway volume) to a storage bucket later means
 * writing one more object of this shape.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export interface FileStorage {
    save(key: string, data: Buffer): Promise<void>;
    read(key: string): Promise<Buffer>;
}

export function folderStorage(root: string): FileStorage {
    const base = path.resolve(root);

    // Keys are built by the server, never from a student's file name. This is the
    // second lock on that door.
    const locate = (key: string): string => {
        const full = path.resolve(base, key);
        if (!full.startsWith(base + path.sep)) throw new Error('Invalid storage key');
        return full;
    };

    return {
        async save(key, data) {
            const file = locate(key);
            await fs.mkdir(path.dirname(file), { recursive: true });
            // 'wx' refuses to overwrite: a stored submission never changes.
            await fs.writeFile(file, data, { flag: 'wx' });
        },
        read: (key) => fs.readFile(locate(key)),
    };
}
