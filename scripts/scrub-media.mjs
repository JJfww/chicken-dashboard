// Remove location data from photo/video files on this computer, using the same code as uploads.
// Run it on any picture added to public/images before deploying.
//   node scripts/scrub-media.mjs FILE...              overwrite each file
//   node scripts/scrub-media.mjs --out DIR FILE...    write scrubbed copies to DIR
import { openAsBlob } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { planScrub, scrubbedBytes } from '../functions/api/_scrub-media.mjs';

const args = process.argv.slice(2);
const out = args[0] === '--out' ? args.splice(0, 2)[1] : null;
for (const file of args) {
    try {
        const blob = await openAsBlob(file);
        const { patches } = await planScrub(blob);
        const bytes = await scrubbedBytes(blob, patches);
        await writeFile(out ? join(out, basename(file)) : file, bytes);
    } catch (error) {
        console.error(`${file}: ${error.message}`);
        process.exitCode = 1;
    }
}
