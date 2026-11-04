// The words of the page that moves a site in, in the languages it speaks itself. The interview's
// first question picks one; any other language the person names keeps these in English while the
// model asks in theirs.

export type TLang = 'en' | 'ru';

/** a Russian noun for a count: one, a few (2–4), many */
function ru(n: number, one: string, few: string, many: string): string {
  const tens = n % 100;
  const units = n % 10;
  if (tens >= 11 && tens <= 14) return many;
  if (units === 1) return one;
  if (units >= 2 && units <= 4) return few;
  return many;
}

const EN = {
  title: 'Move your site to mosetta',
  lead: 'A few questions, and the assistant builds a first version of your site from blocks. You watch it work and change what you like.',
  back: 'Back',
  next: 'Continue',
  skip: 'Skip',
  ownWords: 'Or in your own words',
  ownLanguage: 'Another language',
  connectGithub: 'Connect GitHub',
  githubConnected: 'GitHub connected',
  githubNotConnected: 'GitHub not connected',
  thinkingSite: 'Thinking about your site…',
  thinkingAsk: 'Thinking about what to ask…',
  wordsTitle: 'Anything else about the site?',
  wordsHint: 'What it is for, who it is for, what you like in it and what you would change. Say it if that is easier.',
  wordsPlaceholder: 'My portfolio for clients on Upwork: the demos and the terminal look must stay, the texts can be better.',
  micStop: 'Stop recording',
  micStart: 'Say it instead',
  listening: 'Listening… press to stop',
  writing: 'Writing it down…',
  say: 'Say it',
  notWritten: (why: string) => `What you said could not be written down: ${why}`,
  noMic: 'The microphone is not available here. Type it instead.',
  nameTitle: 'Its address here',
  nameHint: 'Where the new site and its editor live. Your own domain can point here later.',
  creating: 'Creating your site…',
  move: 'Move my site',
  build: 'Build my site',
  buildNote: 'The assistant starts at once, and you watch it work. Nothing is published until you say so.',
  notCreated: 'The site could not be created',
  byInvitation: 'Creating sites is by invitation for now.',
  allCreated: (n: number) => `You have created all ${n} of your sites — `,
  openOne: 'open one of them',
  firstScreen: (host: string) => `The first screen of ${host}`,
  noPicture: 'No picture of it this time',
  opening: (host: string) => `Opening ${host}…`,
  reading: (host: string) => `Reading ${host}…`,
  unreadable: (host: string, why: string) => `${host} could not be read: ${why}. The assistant will try again.`,
  builtWith: 'Built with',
  on: (host: string) => `on ${host}`,
  pages: 'Pages',
  pageCount: (n: number) => (n === 1 ? 'one page' : `${n} pages`),
  typefaces: 'Typefaces',
  colours: 'Colours',
  motion: 'Motion',
  animations: (n: number) => `${n} animation${n === 1 ? '' : 's'}`,
  drawn: 'a drawn background',
  videos: (n: number) => `${n} video${n === 1 ? '' : 's'}`,
  articles: 'Articles',
  wordpress: 'a WordPress blog',
  feed: 'a feed of articles',
  code: 'Code',
};

export type TText = typeof EN;

const RU: TText = {
  title: 'Перенесите свой сайт в mosetta',
  lead: 'Несколько вопросов — и ассистент соберёт первую версию вашего сайта из блоков. Вы видите, как он работает, и меняете что хотите.',
  back: 'Назад',
  next: 'Дальше',
  skip: 'Пропустить',
  ownWords: 'Или своими словами',
  ownLanguage: 'Другой язык',
  connectGithub: 'Подключить GitHub',
  githubConnected: 'GitHub подключён',
  githubNotConnected: 'GitHub не подключён',
  thinkingSite: 'Думаю о вашем сайте…',
  thinkingAsk: 'Думаю, что спросить…',
  wordsTitle: 'Что ещё рассказать о сайте?',
  wordsHint: 'Для чего он, для кого, что в нём нравится и что бы вы поменяли. Можно голосом, если так проще.',
  wordsPlaceholder: 'Портфолио для клиентов с Upwork: демо и терминальный стиль должны остаться, тексты можно улучшить.',
  micStop: 'Остановить запись',
  micStart: 'Сказать голосом',
  listening: 'Слушаю… нажмите, чтобы закончить',
  writing: 'Записываю…',
  say: 'Сказать',
  notWritten: (why) => `Не получилось записать сказанное: ${why}`,
  noMic: 'Микрофон здесь недоступен. Напишите текстом.',
  nameTitle: 'Его адрес здесь',
  nameHint: 'Здесь будут новый сайт и его редактор. Свой домен можно направить сюда позже.',
  creating: 'Создаю сайт…',
  move: 'Перенести сайт',
  build: 'Собрать сайт',
  buildNote: 'Ассистент начнёт сразу, и вы увидите, как он работает. Ничего не публикуется без вашего слова.',
  notCreated: 'Сайт не создался',
  byInvitation: 'Сайты пока создаются по приглашениям.',
  allCreated: (n) => `Вы уже создали все свои сайты (${n}) — `,
  openOne: 'откройте один из них',
  firstScreen: (host) => `Первый экран ${host}`,
  noPicture: 'Снимка на этот раз нет',
  opening: (host) => `Открываю ${host}…`,
  reading: (host) => `Читаю ${host}…`,
  unreadable: (host, why) => `${host} не прочитался: ${why}. Ассистент попробует ещё раз.`,
  builtWith: 'Сделан на',
  on: (host) => `на ${host}`,
  pages: 'Страницы',
  pageCount: (n) => (n === 1 ? 'одна страница' : `${n} ${ru(n, 'страница', 'страницы', 'страниц')}`),
  typefaces: 'Шрифты',
  colours: 'Цвета',
  motion: 'Движение',
  animations: (n) => `${n} ${ru(n, 'анимация', 'анимации', 'анимаций')}`,
  drawn: 'рисованный фон',
  videos: (n) => `${n} видео`,
  articles: 'Статьи',
  wordpress: 'блог на WordPress',
  feed: 'лента статей',
  code: 'Код',
};

export const TEXT: Record<TLang, TText> = { en: EN, ru: RU };
