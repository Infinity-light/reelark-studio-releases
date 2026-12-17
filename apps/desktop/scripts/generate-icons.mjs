import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '..')
const repoRoot = path.resolve(desktopRoot, '..', '..')

let sharp
try {
  const requireDesktop = createRequire(path.join(desktopRoot, 'package.json'))
  sharp = requireDesktop('sharp')
} catch {
  const requireRoot = createRequire(path.join(repoRoot, 'package.json'))
  sharp = requireRoot('sharp')
}

const brandDir = path.join(repoRoot, 'apps', 'storefront', 'public', 'assets', 'brand')
const svgCandidates = [
  path.join(desktopRoot, 'assets', 'reelark-mark.svg'),
  path.join(brandDir, 'reelark-mark.svg'),
]
const sourceSvgPath = svgCandidates.find((p) => existsSync(p))
const buildDir = path.join(desktopRoot, 'build')
if (!existsSync(buildDir)) mkdirSync(buildDir, { recursive: true })

function createIcoBuffer(pngEntries) {
  const count = pngEntries.length
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(count, 4)

  const dirEntries = []
  let offset = 6 + count * 16
  for (const entry of pngEntries) {
    const dir = Buffer.alloc(16)
    dir.writeUInt8(entry.size >= 256 ? 0 : entry.size, 0)
    dir.writeUInt8(entry.size >= 256 ? 0 : entry.size, 1)
    dir.writeUInt8(0, 2)
    dir.writeUInt8(0, 3)
    dir.writeUInt16LE(1, 4)
    dir.writeUInt16LE(32, 6)
    dir.writeUInt32LE(entry.buffer.length, 8)
    dir.writeUInt32LE(offset, 12)
    dirEntries.push(dir)
    offset += entry.buffer.length
  }
  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.buffer)])
}

function createIcnsBuffer(chunks) {
  const bodyParts = chunks.map(({ type, buffer }) => {
    const head = Buffer.alloc(8)
    head.write(type, 0, 4, 'ascii')
    head.writeUInt32BE(8 + buffer.length, 4)
    return Buffer.concat([head, buffer])
  })
  const body = Buffer.concat(bodyParts)
  const fileHead = Buffer.alloc(8)
  fileHead.write('icns', 0, 4, 'ascii')
  fileHead.writeUInt32BE(8 + body.length, 4)
  return Buffer.concat([fileHead, body])
}

async function renderIcon(svgBuffer, size) {
  return sharp(svgBuffer, { density: 384 })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer()
}

async function main() {
  if (!sourceSvgPath) {
    throw new Error(`ReelArk SVG mark not found in: ${svgCandidates.join(', ')}`)
  }
  const svgBuffer = readFileSync(sourceSvgPath)
  const sizes = [16, 32, 48, 64, 128, 256, 512, 1024]
  const rendered = new Map()
  for (const size of sizes) {
    rendered.set(size, await renderIcon(svgBuffer, size))
  }

  writeFileSync(path.join(buildDir, 'icon.png'), rendered.get(1024))
  writeFileSync(
    path.join(buildDir, 'icon.ico'),
    createIcoBuffer([16, 32, 48, 64, 128, 256].map((size) => ({ size, buffer: rendered.get(size) }))),
  )
  writeFileSync(
    path.join(buildDir, 'icon.icns'),
    createIcnsBuffer([
      { type: 'ic07', buffer: rendered.get(128) },
      { type: 'ic08', buffer: rendered.get(256) },
      { type: 'ic09', buffer: rendered.get(512) },
      { type: 'ic10', buffer: rendered.get(1024) },
    ]),
  )

  if (existsSync(brandDir)) {
    writeFileSync(path.join(brandDir, 'reelark-mark-512.png'), rendered.get(512))
    writeFileSync(path.join(brandDir, '..', 'reelark-assistant.png'), rendered.get(256))
  }

  console.log(`Generated ReelArk desktop icons in ${buildDir}: icon.png, icon.ico, icon.icns`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
