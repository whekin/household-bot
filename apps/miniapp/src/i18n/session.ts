export const en = {
  loadingTitle: 'Opening your house',
  loadingBody: 'Checking it’s you…',
  joinTitle: 'Welcome to your household',
  joinBody: 'You’re not in {household} yet. Send a request and an admin will approve it.',
  pendingTitle: 'Join request sent',
  pendingBody:
    '{household}: an admin still has to approve your request. The bot will write when it’s done.',
  openFromGroupTitle: 'Open this from your household group',
  openFromGroupBody:
    'The bot’s message in the household group has a “Join” button: it tells the app which household to open.',
  unexpectedErrorTitle: 'Unable to load the household app',
  unexpectedErrorBody:
    'Open it again from Telegram. If that doesn’t help, ask an admin for a new invite link.',
  dashboardLoadErrorTitle: 'Unable to load household data',
  viewLoadErrorTitle: 'Unable to load this screen',
  dashboardLoadErrorBody: 'Check your connection and try again.',
  householdFallback: 'this household',
  joinAction: 'Join household',
  joining: 'Sending request…',
  botLinkAction: 'Open bot chat',
  telegramOnlyTitle: 'Open this app from Telegram',
  telegramOnlyBody: 'That’s how it knows who you are and which household to show.',
  sessionExpiredTitle: 'Session expired',
  sessionExpiredBody: 'Close the app and open it again from Telegram.'
}

export const ru: Record<keyof typeof en, string> = {
  loadingTitle: 'Открываем ваш дом',
  loadingBody: 'Проверяем, что это вы…',
  joinTitle: 'Добро пожаловать домой',
  joinBody: 'Вы пока не в доме {household}. Отправьте заявку — админ её подтвердит.',
  pendingTitle: 'Заявка отправлена',
  pendingBody: '{household}: заявка ждёт подтверждения админа. Бот напишет, когда всё готово.',
  openFromGroupTitle: 'Откройте приложение из чата дома',
  openFromGroupBody:
    'В группе дома есть сообщение бота с кнопкой «Вступить в дом» — через неё приложение узнает, какой дом открыть.',
  unexpectedErrorTitle: 'Не удалось загрузить приложение',
  unexpectedErrorBody:
    'Откройте его ещё раз из Telegram. Не помогло — попросите у админа новую ссылку-приглашение.',
  dashboardLoadErrorTitle: 'Не удалось загрузить данные дома',
  viewLoadErrorTitle: 'Не удалось загрузить этот экран',
  dashboardLoadErrorBody: 'Проверьте подключение и попробуйте ещё раз.',
  householdFallback: 'этот дом',
  joinAction: 'Вступить в дом',
  joining: 'Отправляем заявку…',
  botLinkAction: 'Открыть чат с ботом',
  telegramOnlyTitle: 'Откройте приложение из Telegram',
  telegramOnlyBody: 'Так оно поймёт, кто вы и какой дом показать.',
  sessionExpiredTitle: 'Сессия истекла',
  sessionExpiredBody: 'Закройте приложение и откройте его заново из Telegram.'
}
