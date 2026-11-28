// Deploys the media gateway Worker (workers/media-gateway). Dry run by default:
// `wrangler deploy --dry-run` bundles and validates without uploading anything.
//   node scripts/deploy-gateway.mjs [--apply]
// The bearer secret MEDIA_GATEWAY_TOKEN is not handled here: deploy-vps generates it once
// and pushes it with `wrangler secret put` (stdin). Deploy the Worker first, then the VPS.
import { fileURLToPath, pathToFileURL } from 'node:url'
import { globalCLI } from './lib/migrationAccess.mjs'

const CONFIG = 'workers/media-gateway/wrangler.jsonc'

export function gatewayDeployArgs(argv) {
  let apply = false
  for (const arg of argv) {
    if (arg === '--apply') apply = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return { apply, args: ['deploy', '--config', CONFIG, ...(apply ? [] : ['--dry-run'])] }
}

function main() {
  const { apply, args } = gatewayDeployArgs(process.argv.slice(2))
  console.log(apply ? 'mode: apply' : 'mode: dry run (pass --apply to deploy)')
  const wrangler = globalCLI('wrangler')
  const result = wrangler(args, {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  process.exit(result.status ?? 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
