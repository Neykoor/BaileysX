import { LRUCache } from 'lru-cache'
import type { WAMessage } from '../Types/Message'
import { downloadMediaMessage, extractMessageContent, getContentType } from './messages.js'
import type { MediaDownloadOptions } from './messages-media.js'
import type { ILogger } from './logger'

export type MediaCacheOptions = {
	maxItems?: number
	maxBytes?: number
	reuploadRequest?: (msg: WAMessage) => Promise<WAMessage>
	logger?: ILogger
	downloadMedia?: typeof downloadMediaMessage
}

const getMediaHash = (message: WAMessage): string | undefined => {
	const mContent = extractMessageContent(message.message)
	if (!mContent) {
		return undefined
	}

	const contentType = getContentType(mContent)
	if (!contentType) {
		return undefined
	}

	const media = mContent[contentType] as { fileSha256?: Uint8Array } | undefined
	if (!media?.fileSha256) {
		return undefined
	}

	return Buffer.from(media.fileSha256).toString('base64')
}

const getCacheKey = (hash: string, options: MediaDownloadOptions = {}): string =>
	options.startByte || options.endByte ? `${hash}:${options.startByte ?? ''}-${options.endByte ?? ''}` : hash

export const makeMediaCache = (opts: MediaCacheOptions = {}) => {
	const cache = new LRUCache<string, Buffer>({
		max: opts.maxItems ?? 200,
		maxSize: opts.maxBytes ?? 200 * 1024 * 1024,
		sizeCalculation: (value: Buffer) => value.byteLength || 1
	})

	const inflight = new Map<string, Promise<Buffer>>()
	const downloadMedia = opts.downloadMedia ?? downloadMediaMessage

	const download = async (message: WAMessage, options: MediaDownloadOptions): Promise<Buffer> => {
		const hash = getMediaHash(message)
		if (!hash) {
			return downloadMedia(message, 'buffer', options, {
				reuploadRequest: opts.reuploadRequest || (async m => m),
				logger: opts.logger || ({ info: () => undefined, debug: () => undefined } as unknown as ILogger)
			})
		}

		const cacheKey = getCacheKey(hash, options)
		const cached = cache.get(cacheKey)
		if (cached) {
			return cached
		}

		const running = inflight.get(cacheKey)
		if (running) {
			return running
		}

		const promise = downloadMedia(message, 'buffer', options, {
			reuploadRequest: opts.reuploadRequest || (async m => m),
			logger: opts.logger || ({ info: () => undefined, debug: () => undefined } as unknown as ILogger)
		})
			.then(buf => {
				cache.set(cacheKey, buf)
				inflight.delete(cacheKey)
				return buf
			})
			.catch(err => {
				inflight.delete(cacheKey)
				throw err
			})

		inflight.set(cacheKey, promise)
		return promise
	}

	const has = (message: WAMessage): boolean => {
		const hash = getMediaHash(message)
		return hash ? cache.has(hash) : false
	}

	const clear = () => {
		cache.clear()
		inflight.clear()
	}

	return {
		download,
		has,
		clear,
		size: () => cache.size,
		bytes: () => cache.calculatedSize
	}
}

export type MediaCache = ReturnType<typeof makeMediaCache>
