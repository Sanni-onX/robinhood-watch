import type { InlineKeyboard } from './telegram.js';

/**
 * A single Telegram bot: API wrapper + its own long-poll listener + its own update offset.
 *
 * The app runs TWO instances — one for token signals/control, one for NFT alerts/minting —
 * so they can be separate @handles. Each polls getUpdates independently; because they have
 * different tokens there's no 409 conflict between them (the conflict rule is per-token).
 * Every send is fire-and-forget so a network blip never crashes a loop.
 */
export interface CallbackEvent { id: string; data: string; messageId?: number; chatId?: number }
export interface CommandEvent { command: string; args: string[]; chatId: number }
export interface MessageEvent { text: string; chatId: number; messageId: number }
export interface BotHandlers {
  onCallback?: (e: CallbackEvent) => Promise<void> | void;
  onCommand?: (e: CommandEvent) => Promise<void> | void;
  onMessage?: (e: MessageEvent) => Promise<void> | void;
}

export interface BotCommand { command: string; description: string }

export class Bot {
  readonly enabled: boolean;
  constructor(
    private readonly token: string,
    private readonly chatId: string,
    readonly label = 'bot',
  ) {
    this.enabled = Boolean(token && chatId);
  }

  private async api(method: string, body: Record<string, unknown>): Promise<any> {
    if (!this.enabled) return null;
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await res.json();
      if (!(j as any).ok) console.error(`[${this.label}] ${method} failed:`, (j as any).description);
      return j;
    } catch (e) {
      console.error(`[${this.label}] ${method} error:`, (e as Error).message);
      return null;
    }
  }

  async send(text: string, keyboard?: InlineKeyboard): Promise<number | null> {
    if (!this.enabled) { console.log(`[${this.label} disabled]\n` + text); return null; }
    const j = await this.api('sendMessage', {
      chat_id: this.chatId, text, parse_mode: 'HTML', disable_web_page_preview: true,
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
    return j?.result?.message_id ?? null;
  }

  answer(callbackId: string, text?: string): Promise<any> {
    return this.api('answerCallbackQuery', { callback_query_id: callbackId, ...(text ? { text, show_alert: false } : {}) });
  }
  editText(messageId: number, text: string, keyboard?: InlineKeyboard): Promise<any> {
    return this.api('editMessageText', {
      chat_id: this.chatId, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true,
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  }
  editMarkup(messageId: number, keyboard: InlineKeyboard): Promise<any> {
    return this.api('editMessageReplyMarkup', { chat_id: this.chatId, message_id: messageId, reply_markup: { inline_keyboard: keyboard } });
  }
  delete(messageId: number): Promise<any> {
    return this.api('deleteMessage', { chat_id: this.chatId, message_id: messageId });
  }
  setCommands(commands: BotCommand[]): Promise<any> {
    return this.api('setMyCommands', { commands });
  }

  /** Long-poll loop. Drains backlog on start so a restart doesn't replay old taps. */
  listen(handlers: BotHandlers): () => void {
    if (!this.enabled) { console.log(`[${this.label}] disabled — no listener`); return () => {}; }
    let offset = 0;
    let stopped = false;

    const tg = (method: string, params: Record<string, unknown>): Promise<any> =>
      fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
      }).then((r) => r.json());

    (async () => {
      try {
        const drain = await tg('getUpdates', { offset: -1, timeout: 0 });
        const last = drain?.result?.at(-1);
        if (last) offset = last.update_id + 1;
      } catch { /* start from 0 */ }
      console.log(`[${this.label}] interactive control active`);
      while (!stopped) {
        try {
          const res = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
          for (const u of (res as any)?.result ?? []) {
            offset = u.update_id + 1;
            try {
              if (u.callback_query && handlers.onCallback) {
                await handlers.onCallback({ id: u.callback_query.id, data: u.callback_query.data ?? '', messageId: u.callback_query.message?.message_id, chatId: u.callback_query.message?.chat?.id });
              } else if (u.message?.text?.startsWith('/') && handlers.onCommand) {
                const parts = (u.message.text as string).trim().split(/\s+/);
                const command = parts[0]!.slice(1).split('@')[0]!.toLowerCase();
                await handlers.onCommand({ command, args: parts.slice(1), chatId: u.message.chat.id });
              } else if (u.message?.text && handlers.onMessage) {
                await handlers.onMessage({ text: u.message.text, chatId: u.message.chat.id, messageId: u.message.message_id });
              }
            } catch (e) { console.error(`[${this.label}] handler error:`, (e as Error).message); }
          }
        } catch (e) {
          console.error(`[${this.label}] poll error:`, (e as Error).message);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    })();

    return () => { stopped = true; };
  }
}
