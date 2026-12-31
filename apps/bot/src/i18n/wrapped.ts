import { pluralRu } from '@household/domain'

import type { WrappedAward } from '../wrapped-summary'
import type { BotLocale } from './types'

// The New Year post (HOUSEBOT-093): four cards, a greeting and the predictions under
// its button. The one place where the bot talks about itself and names the year.
// The greeting is Telegram HTML and the caller escapes what goes in; the rest is plain.

const times = (count: number) => pluralRu(count, ['раз', 'раза', 'раз'])

const ru = {
  since: (month: string) => `считаем с ${month}`,
  home: {
    kicker: 'Кожур подводит итоги',
    // Lines are broken by hand, so «в» never ends one.
    title: (year: number) => ['Наш дом', `в ${year}`],
    rent: (since: string | null) => (since ? `аренда с ${since}` : 'аренда за год'),
    utilities: (since: string | null) => (since ? `коммуналка с ${since}` : 'коммуналка за год'),
    purchases: (count: number, since: string | null) =>
      `${pluralRu(count, ['общая покупка', 'общие покупки', 'общих покупок'])}${since ? ` с ${since}` : ''}`,
    spent: 'ушло на покупки',
    rentAgreed: 'Аренда по договору',
    rentSame: 'не менялась',
    rentStep: (up: boolean | null, since: string) =>
      `${up === null ? 'новая валюта' : up ? 'подорожала' : 'подешевела'} с ${since}`,
    dearestMonth: 'Самый дорогой месяц',
    biggestPurchase: 'Покупка года',
    favourite: 'Самая частая покупка',
    timesBought: (count: number) => `${count} ${times(count)}`
  },
  bot: {
    kicker: 'Исповедь Кожура',
    invitedTitle: ['Год в чате'],
    title: ['Меня не звали,', 'но я пришёл'],
    uninvited: (count: number) => `${times(count)} примерно отвечал без\u00a0спроса`,
    replies: (count: number) =>
      `${pluralRu(count, ['мой ответ', 'моих ответа', 'моих ответов'])} в\u00a0чате`,
    named: (count: number) => `${times(count)} звали по\u00a0имени`,
    anonymous: (count: number) =>
      `${pluralRu(count, ['анонимка', 'анонимки', 'анонимок'])}. Чьи\u00a0— молчу`,
    busiestMonth: 'Самый болтливый месяц',
    quotes: 'Моё избранное',
    note: 'Считал на глаз: иногда меня могли и позвать, а я не заметил. Впредь обещаю молчать. Ну, почти.'
  },
  nominations: {
    kicker: 'Кожур вручает награды',
    title: ['Номинации'],
    awards: {
      purchases: ['Главный архив покупок', (n) => `Покупок записано: ${n}`],
      chores: ['Министерство домашних дел', (n) => `Дел по дому сделано: ${n}`],
      night: ['Ночная смена', (n) => `Покупок записано после полуночи: ${n}`],
      pets: ['Фонд полной миски', (n) => `Покупок для питомцев: ${n}`],
      coffee: ['Кофейный департамент', (n) => `Покупок с кофе: ${n}`],
      cleaning: ['Бюро блеска и чистоты', (n) => `Покупок для чистоты: ${n}`],
      sweets: ['Комитет по сладкому', (n) => `Покупок к чаю: ${n}`],
      bread: ['Хлебная гильдия', (n) => `Покупок с хлебом: ${n}`],
      water: ['Служба водного баланса', (n) => `Покупок с водой: ${n}`],
      chat: ['Горячая линия с Кожуром', (n) => `Обращений ко мне по имени: ${n}`]
    } as Record<WrappedAward, [string, (count: number) => string]>,
    warm: [
      ['Душа дома', 'С таким соседством всем уютнее'],
      ['Секретный ингредиент', 'Без него рецепт дома не работает'],
      ['Тёплый свет в окне', 'По нему дом и узнают'],
      ['Золотой фонд', 'Таких соседей не выдают, их находят'],
      ['Хорошая компания', 'С ней и чайник закипает быстрее'],
      ['Лига доброго утра', 'Дом просыпается в хорошем настроении'],
      ['Посольство уюта', 'Плед, чай и дипломатия'],
      ['Приз жюри', 'Жюри расчувствовалось и не объясняет']
    ] as [string, string][],
    note: 'Жюри — один бот. Апелляции принимаются печеньем.'
  },
  repairs: {
    kicker: 'Признание Кожура',
    title: ['Мне почти', '10 месяцев.'],
    intro: (count: number, days: number) => [
      `За это время в меня влили ${count} ${pluralRu(count, ['коммит', 'коммита', 'коммитов'])}.`,
      `${days} ${pluralRu(days, ['день', 'дня', 'дней'])} меня трогали. В остальные я работал. Ну, пытался.`
    ],
    fixes: (count: number) => pluralRu(count, ['починка', 'починки', 'починок']),
    features: (count: number) => pluralRu(count, ['новое умение', 'новых умения', 'новых умений']),
    commits: (count: number) => pluralRu(count, ['коммит', 'коммита', 'коммитов']),
    night: 'из них с полуночи до шести утра',
    linesAdded: 'Строк кода добавлено',
    linesDeleted: 'Строк кода удалено',
    record: (day: string) => `Рекорд за день, ${day}`,
    recordCommits: (count: number) =>
      `${count} ${pluralRu(count, ['коммит', 'коммита', 'коммитов'])}`,
    botFixes: 'Чинили в самом боте',
    appFixes: 'Чинили в приложении',
    timesFixed: (count: number) => `${count} ${times(count)}`,
    note: 'Немало написанного пришлось стереть. Зато оставшееся считает коммуналку.'
  },
  greeting: [
    '🎉 <b>С Новым годом, дом!</b>',
    '',
    'Спасибо, что в этом году приняли меня в свою компанию. Особенно в те разговоры, куда меня не звали.',
    '',
    'Пусть в новом году у вас будет побольше вечеров, когда все дома, на кухне кто-то смеётся, а чайник приходится ставить третий раз.',
    '',
    'Обнимаю всеми проводами.\nВаш Кожур'
  ].join('\n'),
  predictionButton: 'Вытянуть предсказание',
  toastMembersOnly: 'Предсказания — для участников дома. А вам просто доброго года!',
  toastFailed: 'Не получилось. Попробуйте ещё раз.',
  // Published v1 catalog. Keep wording, length and slot order fixed.
  predictionsV1: [
    'Крышка от контейнера, пропавшая давным-давно, вернётся сама. И приведёт с собой ещё одну, ни к чему не подходящую.',
    'Вас ждёт идеальный омлет. Один раз, в четверг и без свидетелей.',
    'Носок, потерянный в стирке, найдётся в июне. Он отдохнул и готов вернуться в строй.',
    'Чайник будет закипать ровно тогда, когда вам захочется чаю. Пользуйтесь этой суперсилой с умом.',
    'В марте вы откроете холодильник просто посмотреть, и там действительно окажется что-то вкусное.',
    'Плед признает вас своим человеком. Вставать с дивана станет ещё труднее.',
    'Найдётся вещь, которую вы давно перестали искать. Она лежала на самом видном месте и немного обижена.',
    'Комнатное растение выпустит новый лист в вашу честь. Делайте вид, что так и задумано.',
    'Последний кусок пирога однажды достанется вам. Честно, законно и под аплодисменты.',
    'Зарядка весь год будет лежать там, где вы её оставили. Наука пока не может этого объяснить.',
    'Вам покорится простыня на резинке: сложится ровно, с первого раза. О таком рассказывают новым соседям.',
    'Летом вас ждёт вечер, когда никто никуда не спешит, а арбуз оказался сладким.',
    'Любимая кружка весь год будет чистой именно тогда, когда она нужна.',
    'Вы случайно придумаете блюдо, которое дом попросит повторить. Сразу запишите рецепт.',
    'Интернет будет ловить даже на балконе. Особенно во время заката.',
    'Однажды вы зайдёте на кухню на минутку, и это превратится в лучший разговор года.',
    'Мусорный пакет не порвётся ни разу. Звучит невероятно, но звёзды настаивают.',
    'Мигающая лампочка сдастся вам без боя. Она уже слышала, с кем связалась.',
    'Кожур не раз ответит вам невпопад, но один раз — гениально.',
    'Вас ждёт год тёплых полотенец, хрустящего хлеба и песен, которые сами поются на кухне.'
  ]
}

const en: typeof ru = {
  since: (month) => `counting from ${month}`,
  home: {
    kicker: 'Kojori sums it up',
    title: (year) => ['Our home', `in ${year}`],
    rent: (since) => (since ? `rent since ${since}` : 'rent this year'),
    utilities: (since) => (since ? `utilities since ${since}` : 'utilities this year'),
    purchases: (count, since) =>
      `shared ${count === 1 ? 'purchase' : 'purchases'}${since ? ` since ${since}` : ''}`,
    spent: 'spent on purchases',
    rentAgreed: 'Agreed rent',
    rentSame: 'never changed',
    rentStep: (up, since) =>
      `${up === null ? 'currency changed' : up ? 'up' : 'down'} from ${since}`,
    dearestMonth: 'Priciest month',
    biggestPurchase: 'Purchase of the year',
    favourite: 'Most frequent purchase',
    timesBought: (count) => `${count} times`
  },
  bot: {
    kicker: 'Kojori confesses',
    invitedTitle: ['A year in the chat'],
    title: ['Nobody called,', 'but I came'],
    uninvited: (count) => `${count === 1 ? 'time' : 'times'} or so, I replied uninvited`,
    replies: (count) => `${count === 1 ? 'reply' : 'replies'} of mine in\u00a0the\u00a0group`,
    named: (count) => `${count === 1 ? 'time' : 'times'} I was called by name`,
    anonymous: (count) => `anonymous ${count === 1 ? 'message' : 'messages'}. My lips are sealed`,
    busiestMonth: 'Chattiest month',
    quotes: 'My favourites',
    note: 'A rough count: I may have been called and missed it. From now on I will keep quiet. Well, almost.'
  },
  nominations: {
    kicker: 'Kojori presents',
    title: ['The awards'],
    awards: {
      purchases: ['Purchase Archive', (n) => `Purchases written down: ${n}`],
      chores: ['Ministry of Chores', (n) => `Chores done: ${n}`],
      night: ['The Night Shift', (n) => `Purchases logged after midnight: ${n}`],
      pets: ['Full Bowl Foundation', (n) => `Purchases for the pets: ${n}`],
      coffee: ['Department of Coffee', (n) => `Coffee purchases: ${n}`],
      cleaning: ['Bureau of Sparkle', (n) => `Cleaning purchases: ${n}`],
      sweets: ['Sweet Tooth Committee', (n) => `Treats for the table: ${n}`],
      bread: ['Bread Guild', (n) => `Bread purchases: ${n}`],
      water: ['Water Works', (n) => `Water purchases: ${n}`],
      chat: ['Kojori Hotline', (n) => `Times I was called by name: ${n}`]
    },
    warm: [
      ['Soul of the Home', 'Everyone is cosier with a neighbour like this'],
      ['Secret Ingredient', 'The recipe does not work without it'],
      ['Warm Light in the Window', 'That is how you know the house'],
      ['Gold Reserve', 'Neighbours like this are found, not issued'],
      ['Good Company', 'Even the kettle boils faster'],
      ['Good Morning League', 'The house wakes up in a good mood'],
      ['Embassy of Comfort', 'Blankets, tea and diplomacy'],
      ['Jury Prize', 'The jury got emotional and will not explain']
    ],
    note: 'The jury is one bot. Appeals are accepted in cookies.'
  },
  repairs: {
    kicker: 'Kojori admits it',
    title: ['I’m almost', '10 months old.'],
    intro: (count, days) => [
      `In that time, I got ${count} ${count === 1 ? 'commit' : 'commits'}.`,
      `They tinkered with me on ${days} ${days === 1 ? 'day' : 'days'}. The rest of the time I worked. Well, I tried.`
    ],
    fixes: (count) => (count === 1 ? 'fix' : 'fixes'),
    features: (count) => (count === 1 ? 'new skill' : 'new skills'),
    commits: (count) => (count === 1 ? 'commit' : 'commits'),
    night: 'of them between midnight and 6 am',
    linesAdded: 'Lines of code added',
    linesDeleted: 'Lines of code deleted',
    record: (day) => `Daily record, ${day}`,
    recordCommits: (count) => `${count} ${count === 1 ? 'commit' : 'commits'}`,
    botFixes: 'Repairs in the bot',
    appFixes: 'Repairs in the app',
    timesFixed: (count) => `${count} ${count === 1 ? 'time' : 'times'}`,
    note: 'A good part of it had to be erased. What is left counts the utilities.'
  },
  greeting: [
    '🎉 <b>Happy New Year, everyone!</b>',
    '',
    'Thanks for making room for me this year. Especially in the conversations nobody invited me to.',
    '',
    'Here’s to more evenings when everyone’s home, someone’s laughing in the kitchen and the kettle goes on for the third time.',
    '',
    'Hugs with all my wires.\nYours, Kojori'
  ].join('\n'),
  predictionButton: 'Draw a prediction',
  toastMembersOnly: 'Predictions are for household members. A kind year to you anyway!',
  toastFailed: 'That did not work. Please try again.',
  // Published v1 catalog. Keep wording, length and slot order fixed.
  predictionsV1: [
    'A container lid lost ages ago will come back by itself. It will bring a friend that fits nothing.',
    'A perfect omelette awaits you. Once, on a Thursday, with no witnesses.',
    'The sock lost in the wash will turn up in June, well rested and ready to serve.',
    'The kettle will boil exactly when you want tea. Use this superpower wisely.',
    'In March you will open the fridge just to look, and there will really be something tasty.',
    'The blanket will accept you as its human. Leaving the sofa will get even harder.',
    'Something you gave up looking for will turn up. It was in plain sight and is slightly offended.',
    'A houseplant will grow a new leaf in your honour. Act as if it was the plan.',
    'One day the last slice of pie will be yours. Fairly, legally and to applause.',
    'All year the charger will be right where you left it. Science cannot explain this yet.',
    'You will fold a fitted sheet neatly on the first try. New neighbours will hear the legend.',
    'A summer evening awaits you when nobody is in a hurry and the watermelon is sweet.',
    'Your favourite mug will be clean exactly when you need it. All year.',
    'You will invent a dish by accident and the house will ask for it again. Write the recipe down.',
    'The internet will work even on the balcony. Especially at sunset.',
    'You will step into the kitchen for a minute, and it will become the best talk of the year.',
    'The bin bag will not tear even once. Sounds unlikely, but the stars insist.',
    'The flickering light bulb will surrender to you without a fight. It has heard the stories.',
    'Kojori will often answer you off topic, but once it will be brilliant.',
    'A year of warm towels, crusty bread and songs that sing themselves in the kitchen awaits you.'
  ]
}

export const wrappedCopy: Record<BotLocale, typeof ru> = { ru, en }
