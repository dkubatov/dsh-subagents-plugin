import assert from 'node:assert/strict'
import test from 'node:test'

import { readPeProductVersionFromBuffer } from './read-pe-version.mjs'

function align4(value) {
  return Math.ceil(value / 4) * 4
}

function versionBlob(version) {
  const key = Buffer.from('ProductVersion\0', 'utf16le')
  const value = Buffer.from(`${version}\0`, 'utf16le')
  const structureOffset = 0x40
  const valueOffset = structureOffset + align4(6 + key.length)
  const structureLength = valueOffset + value.length - structureOffset
  const blob = Buffer.alloc(valueOffset + value.length)

  blob.writeUInt16LE(structureLength, structureOffset)
  blob.writeUInt16LE(version.length + 1, structureOffset + 2)
  blob.writeUInt16LE(1, structureOffset + 4)
  key.copy(blob, structureOffset + 6)
  value.copy(blob, valueOffset)
  return blob
}

function peWithVersion(version) {
  const peOffset = 0x80
  const optionalHeader = peOffset + 24
  const optionalHeaderSize = 0xf0
  const sectionTable = optionalHeader + optionalHeaderSize
  const resourceBase = 0x200
  const resourceRva = 0x1000
  const versionInfo = versionBlob(version)
  const versionRelative = 0x100
  const buffer = Buffer.alloc(0x600)

  buffer.writeUInt32LE(peOffset, 0x3c)
  buffer.writeUInt32LE(0x00004550, peOffset)
  buffer.writeUInt16LE(1, peOffset + 6)
  buffer.writeUInt16LE(optionalHeaderSize, peOffset + 20)
  buffer.writeUInt16LE(0x20b, optionalHeader)
  buffer.writeUInt32LE(resourceBase, optionalHeader + 60)
  buffer.writeUInt32LE(resourceRva, optionalHeader + 112 + 16)
  buffer.writeUInt32LE(0x300, optionalHeader + 112 + 20)

  buffer.writeUInt32LE(0x300, sectionTable + 8)
  buffer.writeUInt32LE(resourceRva, sectionTable + 12)
  buffer.writeUInt32LE(0x400, sectionTable + 16)
  buffer.writeUInt32LE(resourceBase, sectionTable + 20)

  buffer.writeUInt16LE(1, resourceBase + 14)
  buffer.writeUInt32LE(16, resourceBase + 16)
  buffer.writeUInt32LE(0x80000020, resourceBase + 20)
  buffer.writeUInt16LE(1, resourceBase + 0x20 + 14)
  buffer.writeUInt32LE(1, resourceBase + 0x20 + 16)
  buffer.writeUInt32LE(0x80000040, resourceBase + 0x20 + 20)
  buffer.writeUInt16LE(1, resourceBase + 0x40 + 14)
  buffer.writeUInt32LE(0x409, resourceBase + 0x40 + 16)
  buffer.writeUInt32LE(0x60, resourceBase + 0x40 + 20)
  buffer.writeUInt32LE(resourceRva + versionRelative, resourceBase + 0x60)
  buffer.writeUInt32LE(versionInfo.length, resourceBase + 0x64)
  versionInfo.copy(buffer, resourceBase + versionRelative)
  return buffer
}

test('reads a prerelease ProductVersion resource', () => {
  const pe = peWithVersion('0.169.0-alpha.11.1')
  assert.equal(readPeProductVersionFromBuffer(pe), '0.169.0-alpha.11.1')
})

test('rejects input without a PE signature', () => {
  assert.throws(() => readPeProductVersionFromBuffer(Buffer.alloc(128)), /invalid PE signature/)
})
