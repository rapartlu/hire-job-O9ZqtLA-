export type AlertType =
  | 'trade_fill'
  | 'trade_intent'
  | 'ws_disconnect'
  | 'ws_reconnect'
  | 'error';

interface TelegramAlert {
  type: AlertType;
  message: string;
  data?: Record<string, unknown>;
}

export async function sendAlert(
  alert: TelegramAlert,
  botToken: string | undefined,
  chatId: string | undefined
): Promise<void> {
  if (!botToken || !chatId) return;

  const emoji: Record<AlertType, string> = {
    trade_fill: '✅',
    trade_intent: '📋',
    ws_disconnect: '🔴',
    ws_reconnect: '🟢',
    error: '⚠️',
  };

  const text = `${emoji[alert.type]} *${alert.type.replace(/_/g, ' ').toUpperCase()}*\n${alert.message}`;

  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'Markdown',
    }),
  }).catch(() => {
    // Non-fatal: alert delivery failure should not crash the bot
  });
}
