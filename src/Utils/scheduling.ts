import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage } from '../Types'

export type ScheduledMessageStatus = 'pending' | 'sent' | 'failed' | 'cancelled'

export type ScheduledMessage = {
	id: string
	jid: string
	content: AnyMessageContent
	options?: MiscMessageGenerationOptions
	scheduledTime: Date
	createdAt: Date
	status: ScheduledMessageStatus
	messageId?: string
	error?: string
	attempts?: number
}

export type SendMessageFn = (
	jid: string,
	content: AnyMessageContent,
	options?: MiscMessageGenerationOptions
) => Promise<WAMessage | undefined>

export type ScheduledMessageStore = {
	loadPending: () => Promise<ScheduledMessage[]>
	save: (scheduled: ScheduledMessage) => Promise<void>
	update: (scheduled: ScheduledMessage) => Promise<void>
	delete: (id: string) => Promise<void>
	close?: () => void
}

export type MessageSchedulerOptions = {
	maxQueue?: number
	checkInterval?: number
	maxAttempts?: number
	retryDelayMs?: number
	shouldRetry?: (error: unknown) => boolean
	onSent?: (scheduled: ScheduledMessage, message: WAMessage | undefined) => void
	onFailed?: (scheduled: ScheduledMessage, error: unknown) => void
	logger?: { debug: (...args: any[]) => void; warn: (...args: any[]) => void }
	store?: ScheduledMessageStore
}

const RETRYABLE_STATUS_CODES = new Set([408, 428, 503])

const defaultShouldRetry = (error: unknown): boolean => {
	const statusCode = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode
	return statusCode !== undefined && RETRYABLE_STATUS_CODES.has(statusCode)
}

export class MessageScheduler {
	private queue = new Map<string, ScheduledMessage>()
	private timer?: NodeJS.Timeout
	private restorePromise?: Promise<void>
	private restored = false
	private readonly sendMessage: SendMessageFn
	private readonly options: Required<Omit<MessageSchedulerOptions, 'logger' | 'store'>> &
		Pick<MessageSchedulerOptions, 'logger' | 'store'>

	constructor(sendMessage: SendMessageFn, options: MessageSchedulerOptions = {}) {
		this.sendMessage = sendMessage
		this.options = {
			maxQueue: options.maxQueue ?? 1000,
			checkInterval: options.checkInterval ?? 1000,
			maxAttempts: options.maxAttempts ?? 3,
			retryDelayMs: options.retryDelayMs ?? 5000,
			shouldRetry: options.shouldRetry ?? defaultShouldRetry,
			onSent: options.onSent ?? (scheduled => options.logger?.debug({ id: scheduled.id, jid: scheduled.jid }, 'scheduled message sent')),
			onFailed:
				options.onFailed ??
				((scheduled, error) => options.logger?.warn({ id: scheduled.id, jid: scheduled.jid, error }, 'scheduled message failed to send')),
			logger: options.logger,
			store: options.store
		}
	}

	private async persist(action: 'save' | 'update', scheduled: ScheduledMessage) {
		const store = this.options.store
		if (!store) {
			return
		}

		try {
			if (action === 'save') {
				await store.save(scheduled)
			} else {
				await store.update(scheduled)
			}
		} catch (error) {
			this.options.logger?.warn({ id: scheduled.id, jid: scheduled.jid, error }, 'failed to persist scheduled message')
		}
	}

	restore(): Promise<void> {
		if (!this.options.store || this.restored) {
			return Promise.resolve()
		}

		if (this.restorePromise) {
			return this.restorePromise
		}

		this.restorePromise = (async () => {
			try {
				const pending = await this.options.store!.loadPending()
				for (const scheduled of pending) {
					if (!this.queue.has(scheduled.id)) {
						this.queue.set(scheduled.id, scheduled)
					}
				}

				this.restored = true
				if (this.queue.size > 0) {
					this.ensureTimerRunning()
				}
			} catch (error) {
				this.options.logger?.warn({ error }, 'failed to restore scheduled messages')
			} finally {
				this.restorePromise = undefined
			}
		})()

		return this.restorePromise
	}

	private generateId(): string {
		return `sched_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
	}

	schedule(jid: string, content: AnyMessageContent, scheduledTime: Date, options?: MiscMessageGenerationOptions): ScheduledMessage {
		if (this.queue.size >= this.options.maxQueue) {
			throw new Error(`Maximum queue size (${this.options.maxQueue}) reached`)
		}

		if (scheduledTime.getTime() <= Date.now()) {
			throw new Error('Scheduled time must be in the future')
		}

		const scheduled: ScheduledMessage = {
			id: this.generateId(),
			jid,
			content,
			options,
			scheduledTime,
			createdAt: new Date(),
			status: 'pending'
		}

		this.queue.set(scheduled.id, scheduled)
		void this.persist('save', scheduled)
		this.ensureTimerRunning()
		return scheduled
	}

	scheduleDelay(jid: string, content: AnyMessageContent, delayMs: number, options?: MiscMessageGenerationOptions): ScheduledMessage {
		return this.schedule(jid, content, new Date(Date.now() + delayMs), options)
	}

	cancel(id: string): boolean {
		const scheduled = this.queue.get(id)
		if (scheduled && scheduled.status === 'pending') {
			scheduled.status = 'cancelled'
			this.queue.delete(id)
			void this.persist('update', scheduled)
			return true
		}

		return false
	}

	cancelForJid(jid: string): number {
		let cancelled = 0
		for (const [id, scheduled] of this.queue) {
			if (scheduled.jid === jid && scheduled.status === 'pending') {
				scheduled.status = 'cancelled'
				this.queue.delete(id)
				void this.persist('update', scheduled)
				cancelled++
			}
		}

		return cancelled
	}

	getPending(): ScheduledMessage[] {
		return Array.from(this.queue.values()).filter(s => s.status === 'pending')
	}

	get(id: string): ScheduledMessage | undefined {
		return this.queue.get(id)
	}

	clearAll(): number {
		const count = this.queue.size
		for (const scheduled of this.queue.values()) {
			scheduled.status = 'cancelled'
			void this.persist('update', scheduled)
		}

		this.queue.clear()
		this.stopTimer()
		return count
	}

	getStats() {
		return {
			pending: this.queue.size,
			restored: this.restored,
			persistent: !!this.options.store
		}
	}

	private isProcessing = false

	private async processQueue() {
		if (this.isProcessing) return
		this.isProcessing = true

		try {
			const now = Date.now()
			for (const [id, scheduled] of this.queue) {
				if (scheduled.status !== 'pending') continue
				if (scheduled.scheduledTime.getTime() > now) continue

				try {
					const message = await this.sendMessage(scheduled.jid, scheduled.content, scheduled.options)
					scheduled.status = 'sent'
					scheduled.messageId = message?.key?.id ?? undefined
					try {
						this.options.onSent(scheduled, message)
					} catch (callbackError) {
						this.options.logger?.warn({ id: scheduled.id, jid: scheduled.jid, callbackError }, 'onSent callback threw')
					}
				} catch (error) {
					scheduled.attempts = (scheduled.attempts ?? 0) + 1
					if (scheduled.attempts < this.options.maxAttempts && this.options.shouldRetry(error)) {
						scheduled.scheduledTime = new Date(Date.now() + this.options.retryDelayMs * scheduled.attempts)
						scheduled.error = (error as Error)?.message ?? String(error)
						this.options.logger?.warn(
							{ id: scheduled.id, jid: scheduled.jid, attempts: scheduled.attempts },
							'scheduled message failed, will retry'
						)
						await this.persist('update', scheduled)
						continue
					}

					scheduled.status = 'failed'
					scheduled.error = (error as Error)?.message ?? String(error)
					try {
						this.options.onFailed(scheduled, error)
					} catch (callbackError) {
						this.options.logger?.warn({ id: scheduled.id, jid: scheduled.jid, callbackError }, 'onFailed callback threw')
					}
				}

				await this.persist('update', scheduled)
				this.queue.delete(id)
			}

			if (this.queue.size === 0) {
				this.stopTimer()
			}
		} finally {
			this.isProcessing = false
		}
	}

	private ensureTimerRunning() {
		if (!this.timer) {
			this.timer = setInterval(() => void this.processQueue(), this.options.checkInterval)
			this.timer.unref?.()
		}
	}

	private stopTimer() {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = undefined
		}
	}

	stop() {
		this.stopTimer()
	}

	start() {
		void this.restore()
		if (this.queue.size > 0) this.ensureTimerRunning()
	}
}

export const createMessageScheduler = (sendMessage: SendMessageFn, options?: MessageSchedulerOptions) => new MessageScheduler(sendMessage, options)
