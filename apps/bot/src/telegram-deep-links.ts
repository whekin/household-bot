/**
 * Opens the mini app straight from any chat, the group included: one tap, no detour
 * through a private chat with the bot.
 */
export function buildMiniAppDirectLink(
  botUsername: string | undefined,
  start?: string
): string | null {
  const normalizedBotUsername = botUsername?.trim()
  return normalizedBotUsername
    ? `https://t.me/${normalizedBotUsername}/app${start ? '?startapp=' + encodeURIComponent(start) : ''}`
    : null
}
