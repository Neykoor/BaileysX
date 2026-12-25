import type { GroupMetadata, GroupParticipant } from '../../Types'
import { normalizeJid } from './jid'

const participantIds = (p: GroupParticipant): string[] => {
	const ids = new Set<string>()
	for (const candidate of [p.id, p.lid, p.phoneNumber]) {
		const normalized = normalizeJid(candidate)
		if (normalized) ids.add(normalized)
	}

	return [...ids]
}

const matches = (p: GroupParticipant, normalized: string) => participantIds(p).includes(normalized)

const isAdminParticipant = (p: GroupParticipant) => p.admin === 'admin' || p.admin === 'superadmin'

export const getGroupAdmins = (meta: GroupMetadata): string[] => {
	const arr = meta?.participants || []
	return [...new Set(arr.filter(isAdminParticipant).flatMap(participantIds))]
}

export const getGroupSuperAdmins = (meta: GroupMetadata): string[] => {
	const arr = meta?.participants || []
	return [...new Set(arr.filter(p => p.admin === 'superadmin').flatMap(participantIds))]
}

export const isGroupAdmin = (meta: GroupMetadata, jid?: string | null) => {
	const n = normalizeJid(jid)
	if (!n) return false
	return (meta?.participants || []).some(p => isAdminParticipant(p) && matches(p, n))
}

export const isGroupSuperAdmin = (meta: GroupMetadata, jid?: string | null) => {
	const n = normalizeJid(jid)
	if (!n) return false
	return (meta?.participants || []).some(p => p.admin === 'superadmin' && matches(p, n))
}

export const isBotAdmin = (meta: GroupMetadata, botJid?: string | null) => isGroupAdmin(meta, botJid)

export const getParticipant = (meta: GroupMetadata, jid?: string | null) => {
	const n = normalizeJid(jid)
	if (!n) return undefined
	return (meta?.participants || []).find(p => matches(p, n))
}
