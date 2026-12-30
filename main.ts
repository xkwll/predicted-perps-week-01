// Sandbox entrypoint: copy the bind receipt to /output/PREDICTED.json.
// The live bot (node/bot.mjs) runs outside the sandbox on predicted.gg.
import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync('/output', { recursive: true });
copyFileSync('/bot/PREDICTED.json', '/output/PREDICTED.json');
console.log('PREDICTED.json copied to /output');
