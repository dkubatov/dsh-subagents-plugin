import { readFileSync } from 'node:fs'

const PE_SIGNATURE = 0x00004550
const PE32_MAGIC = 0x10b
const PE32_PLUS_MAGIC = 0x20b
const RESOURCE_DIRECTORY_INDEX = 2
const VERSION_RESOURCE_ID = 16
const DIRECTORY_BIT = 0x80000000

function assertRange(buffer, offset, length, label) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
    || offset < 0 || length < 0 || offset > buffer.length - length) {
    throw new Error(`invalid PE ${label}`)
  }
}

function uint16(buffer, offset, label) {
  assertRange(buffer, offset, 2, label)
  return buffer.readUInt16LE(offset)
}

function uint32(buffer, offset, label) {
  assertRange(buffer, offset, 4, label)
  return buffer.readUInt32LE(offset)
}

function align4(value) {
  return Math.ceil(value / 4) * 4
}

function rvaToOffset(buffer, sectionTableOffset, sectionCount, sizeOfHeaders, rva, length) {
  if (rva < sizeOfHeaders) {
    assertRange(buffer, rva, length, 'header RVA')
    return rva
  }

  assertRange(buffer, sectionTableOffset, sectionCount * 40, 'section table')
  for (let index = 0; index < sectionCount; index += 1) {
    const section = sectionTableOffset + index * 40
    const virtualSize = uint32(buffer, section + 8, 'section virtual size')
    const virtualAddress = uint32(buffer, section + 12, 'section virtual address')
    const rawSize = uint32(buffer, section + 16, 'section raw size')
    const rawOffset = uint32(buffer, section + 20, 'section raw offset')
    const span = Math.max(virtualSize, rawSize)

    if (rva < virtualAddress || rva - virtualAddress >= span) continue
    const delta = rva - virtualAddress
    if (delta > rawSize - length) throw new Error('invalid PE resource RVA')
    assertRange(buffer, rawOffset + delta, length, 'resource data')
    return rawOffset + delta
  }

  throw new Error('PE resource RVA is outside every section')
}

function resourceOffset(buffer, base, size, relative, length, label) {
  if (!Number.isSafeInteger(relative) || relative < 0 || relative > size - length) {
    throw new Error(`invalid PE ${label}`)
  }
  assertRange(buffer, base + relative, length, label)
  return base + relative
}

function resourceEntries(buffer, base, size, relative) {
  const directory = resourceOffset(buffer, base, size, relative, 16, 'resource directory')
  const namedCount = uint16(buffer, directory + 12, 'named resource count')
  const idCount = uint16(buffer, directory + 14, 'id resource count')
  const count = namedCount + idCount
  resourceOffset(buffer, base, size, relative + 16, count * 8, 'resource entries')

  return Array.from({ length: count }, (_, index) => {
    const entry = directory + 16 + index * 8
    return {
      name: uint32(buffer, entry, 'resource name'),
      target: uint32(buffer, entry + 4, 'resource target'),
    }
  })
}

function versionDataEntry(buffer, resourceBase, resourceSize) {
  const root = resourceEntries(buffer, resourceBase, resourceSize, 0)
  const version = root.find(entry => (entry.name & DIRECTORY_BIT) === 0
    && (entry.name & 0xffff) === VERSION_RESOURCE_ID)
  if (!version) throw new Error('PE has no version resource')

  let target = version.target
  for (let depth = 0; depth < 4; depth += 1) {
    if ((target & DIRECTORY_BIT) === 0) {
      return resourceOffset(buffer, resourceBase, resourceSize, target, 16, 'version data entry')
    }
    const entries = resourceEntries(buffer, resourceBase, resourceSize, target & 0x7fffffff)
    if (entries.length === 0) throw new Error('PE version resource directory is empty')
    target = entries[0].target
  }

  throw new Error('PE version resource is nested too deeply')
}

function versionString(buffer, key) {
  const encodedKey = Buffer.from(`${key}\0`, 'utf16le')
  let searchFrom = 0

  while (searchFrom < buffer.length) {
    const keyOffset = buffer.indexOf(encodedKey, searchFrom)
    if (keyOffset < 0) return undefined
    const structureOffset = keyOffset - 6

    if (structureOffset >= 0) {
      const structureLength = uint16(buffer, structureOffset, 'version string length')
      const valueLength = uint16(buffer, structureOffset + 2, 'version value length')
      const type = uint16(buffer, structureOffset + 4, 'version string type')
      const structureEnd = structureOffset + structureLength
      const valueOffset = structureOffset + align4(keyOffset + encodedKey.length - structureOffset)
      const valueBytes = valueLength * 2

      if (type === 1 && structureLength >= 6 + encodedKey.length
        && structureEnd <= buffer.length && valueOffset <= structureEnd - valueBytes) {
        const value = buffer.toString('utf16le', valueOffset, valueOffset + valueBytes)
          .replace(/\0+$/, '')
          .trim()
        if (value) return value
      }
    }

    searchFrom = keyOffset + 2
  }

  return undefined
}

function fixedFileVersion(buffer) {
  const totalLength = uint16(buffer, 0, 'version info length')
  const valueLength = uint16(buffer, 2, 'fixed version length')
  if (totalLength < 6) throw new Error('invalid PE version info length')
  assertRange(buffer, 0, totalLength, 'version info')

  let keyEnd = 6
  while (keyEnd + 1 < totalLength && uint16(buffer, keyEnd, 'version info key') !== 0) {
    keyEnd += 2
  }
  if (keyEnd + 1 >= totalLength) throw new Error('unterminated PE version info key')
  const key = buffer.toString('utf16le', 6, keyEnd)
  if (key !== 'VS_VERSION_INFO') throw new Error('invalid PE version info key')

  const fixedOffset = align4(keyEnd + 2)
  if (valueLength < 52 || fixedOffset > totalLength - valueLength) {
    throw new Error('PE has no fixed file version')
  }
  if (uint32(buffer, fixedOffset, 'fixed version signature') !== 0xfeef04bd) {
    throw new Error('invalid PE fixed version signature')
  }

  const versionMs = uint32(buffer, fixedOffset + 8, 'file version MS')
  const versionLs = uint32(buffer, fixedOffset + 12, 'file version LS')
  const parts = [versionMs >>> 16, versionMs & 0xffff, versionLs >>> 16, versionLs & 0xffff]
  if (parts.length > 3 && parts.at(-1) === 0) parts.pop()
  return parts.join('.')
}

export function readPeProductVersionFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('PE input must be a Buffer')
  const peOffset = uint32(buffer, 0x3c, 'header offset')
  if (uint32(buffer, peOffset, 'signature') !== PE_SIGNATURE) throw new Error('invalid PE signature')

  const sectionCount = uint16(buffer, peOffset + 6, 'section count')
  const optionalHeaderSize = uint16(buffer, peOffset + 20, 'optional header size')
  const optionalHeader = peOffset + 24
  assertRange(buffer, optionalHeader, optionalHeaderSize, 'optional header')

  const magic = uint16(buffer, optionalHeader, 'optional header magic')
  const dataDirectories = magic === PE32_MAGIC
    ? optionalHeader + 96
    : magic === PE32_PLUS_MAGIC
      ? optionalHeader + 112
      : undefined
  if (dataDirectories === undefined) throw new Error('unsupported PE optional header')

  const resourceDirectory = dataDirectories + RESOURCE_DIRECTORY_INDEX * 8
  if (resourceDirectory > optionalHeader + optionalHeaderSize - 8) {
    throw new Error('PE optional header has no resource directory')
  }
  const resourceRva = uint32(buffer, resourceDirectory, 'resource RVA')
  const resourceSize = uint32(buffer, resourceDirectory + 4, 'resource size')
  if (resourceRva === 0 || resourceSize === 0) throw new Error('PE has no resources')

  const sectionTable = optionalHeader + optionalHeaderSize
  const sizeOfHeaders = uint32(buffer, optionalHeader + 60, 'header size')
  const resourceBase = rvaToOffset(
    buffer,
    sectionTable,
    sectionCount,
    sizeOfHeaders,
    resourceRva,
    resourceSize,
  )
  const dataEntry = versionDataEntry(buffer, resourceBase, resourceSize)
  const versionRva = uint32(buffer, dataEntry, 'version data RVA')
  const versionSize = uint32(buffer, dataEntry + 4, 'version data size')
  if (versionSize === 0) throw new Error('PE version resource is empty')
  const versionOffset = rvaToOffset(
    buffer,
    sectionTable,
    sectionCount,
    sizeOfHeaders,
    versionRva,
    versionSize,
  )
  const versionInfo = buffer.subarray(versionOffset, versionOffset + versionSize)

  return versionString(versionInfo, 'ProductVersion')
    ?? versionString(versionInfo, 'FileVersion')
    ?? fixedFileVersion(versionInfo)
}

export function readPeProductVersion(path) {
  return readPeProductVersionFromBuffer(readFileSync(path))
}
