import fileProfiles from './config.json'
import { readSettingText, writeSettingText } from '@/data/repo.js'
import { createDefaultConfig } from './defaults.js'
import { getActiveProfile, normalizeConfig, normalizeProfileFile } from './validate.js'

// 配置文件是默认值（随版本发布），运行时的改动走 repo 的 settings 段：
// 本机模式写 localStorage，服务端模式写服务端文档。文件本身不再被开发态改写。
// 文件内有多套「配置方案」，同一时刻只有 activeProfileId 生效。
export const CONFIG_FILE_NAME = 'stockingConfig.json'
export const CONFIG_STORAGE_KEY = 'stocking-config:v4'

let currentProfiles = null

function readCache() {
  try {
    const raw = readSettingText(CONFIG_STORAGE_KEY)
    if (!raw) return null
    return normalizeProfileFile(JSON.parse(raw))
  } catch (error) {
    console.warn('Failed to read cached stocking config', error)
    return null
  }
}

function writeCache(profiles) {
  return writeSettingText(CONFIG_STORAGE_KEY, JSON.stringify(profiles))
}

function stampOf(profiles) {
  const stamp = Date.parse(profiles?.updatedAt ?? '')
  return Number.isFinite(stamp) ? stamp : 0
}

// 源文件与本地缓存都带 updatedAt：取更新的一份，保存后两者同步。
export function loadProfiles() {
  if (currentProfiles) return currentProfiles

  const fileSnapshot = normalizeProfileFile(fileProfiles)
  const cached = readCache()
  currentProfiles =
    cached && stampOf(cached) > stampOf(fileSnapshot) ? cached : fileSnapshot
  return currentProfiles
}

export function getProfiles() {
  return loadProfiles()
}

// 当前激活方案的单份配置：引擎、校验与页面只消费这个形态。
export function getConfig() {
  return getActiveProfile(loadProfiles()).config
}

export function loadConfig() {
  return getConfig()
}

export function setProfilesRuntime(profiles) {
  currentProfiles = normalizeProfileFile(profiles)
  return currentProfiles
}

// 兼容旧调用：覆盖当前激活方案。
export function setConfigRuntime(config) {
  const profiles = loadProfiles()
  const active = getActiveProfile(profiles)
  currentProfiles = normalizeProfileFile({
    ...profiles,
    profiles: profiles.profiles.map((profile) =>
      profile.id === active.id ? { ...profile, config: normalizeConfig(config) } : profile,
    ),
  })
  return getConfig()
}

// 保存：更新运行时并写入 repo 的 settings 段（本机是 localStorage，服务端是服务端文档）。
// written 恒为 false —— 开发态不再回写 config.json；保留字段是为了不打断既有调用方。
export async function saveProfiles(profiles) {
  const next = normalizeProfileFile({ ...profiles, updatedAt: new Date().toISOString() })
  currentProfiles = next
  await writeCache(next)
  return { profiles: next, config: getActiveProfile(next).config, written: false }
}

/** server 模式：别人改了配置，丢掉运行时缓存重新从 repo 读一份（不动内存里的对象，返回新值给 store 替换） */
export function refreshProfiles() {
  currentProfiles = null
  return loadProfiles()
}

// 兼容旧调用：把单份配置写进当前激活方案。
export async function saveConfig(config) {
  const profiles = loadProfiles()
  const active = getActiveProfile(profiles)
  return saveProfiles({
    ...profiles,
    profiles: profiles.profiles.map((profile) =>
      profile.id === active.id
        ? {
            ...profile,
            config: normalizeConfig({ ...config, updatedAt: new Date().toISOString() }),
          }
        : profile,
    ),
  })
}

export async function activateProfile(profileId) {
  const profiles = loadProfiles()
  if (!profiles.profiles.some((profile) => profile.id === profileId)) {
    return { profiles, config: getActiveProfile(profiles).config, written: false }
  }
  return saveProfiles({ ...profiles, activeProfileId: profileId })
}

// 恢复默认只作用于当前激活方案，其他方案保持不变。
export async function resetConfig() {
  const profiles = loadProfiles()
  const active = getActiveProfile(profiles)
  return saveProfiles({
    ...profiles,
    profiles: profiles.profiles.map((profile) =>
      profile.id === active.id ? { ...profile, config: createDefaultConfig() } : profile,
    ),
  })
}

export function exportConfigFile(profiles) {
  const target = normalizeProfileFile(profiles)
  const blob = new Blob([`${JSON.stringify(target, null, 2)}\n`], {
    type: 'application/json',
  })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = CONFIG_FILE_NAME
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// 导入：只认 v4 多方案文件，v1/v2/v3 旧配置一律按默认重建。
export function importConfigFile(text) {
  return normalizeProfileFile(JSON.parse(text))
}
