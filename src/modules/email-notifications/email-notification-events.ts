import type { EmailNotificationAudience } from '@win-win/admin-sections';
import { DESIGNER_INVITE_TTL_LABEL } from '../auth/designer-invite.constants';

/**
 * Реестр редактируемых email-уведомлений — единственный источник их текстов:
 * тексты по умолчанию отсюда же уходят резервной отправкой, если шаблон из БД не собрался.
 * Письма с кодами, ссылками сброса и паролями сотрудников сюда намеренно не входят —
 * их текст остаётся в `auth/mail-templates.ts`, чтобы правка в админке не сломала вход.
 */

export const EMAIL_NOTIFICATION_EVENT_KEYS = [
  'designer_invite',
  'designer_invite_structure_approved',
  'designer_invite_structure_rejected',
  'designer_invite_structure_approved_inviter',
  'designer_invite_structure_rejected_inviter',
  'partner_approved',
  'order_chat_reply',
  'sourcing_chat_reply',
  'product_qa_reply',
  'product_qa_rejected',
  'staff_order_chat_message',
  'staff_sourcing_chat_message',
  'staff_support_chat_message',
  'support_chat_reply',
  'staff_order_submitted',
  'staff_sourcing_submitted',
  'ddp_quote_received',
  'staff_ddp_quote_submitted',
  'staff_china_tour_application',
  'staff_china_tour_review',
  'staff_product_qa_question',
] as const;

export type EmailNotificationEventKey = (typeof EMAIL_NOTIFICATION_EVENT_KEYS)[number];

export type { EmailNotificationAudience };

export const EMAIL_SNIPPET_KEYS = ['cta.button', 'block.quote', 'block.details'] as const;

export type EmailSnippetKey = (typeof EMAIL_SNIPPET_KEYS)[number];

export type EmailVariableDef = {
  key: string;
  label: string;
  /** Может быть пустым — такие ключи разрешены в `{{#if key}}`. */
  optional?: boolean;
};

export type EmailTemplateVars = Record<string, string | null | undefined>;

export type EmailNotificationEventDef = {
  key: EmailNotificationEventKey;
  audience: EmailNotificationAudience;
  label: string;
  description: string;
  variables: EmailVariableDef[];
  /** `{{cta.button}}` — кнопка; ссылка берётся из переменной `urlKey`. */
  cta: { label: string; urlKey: string; withLinkFallback?: boolean };
  /** `{{block.quote}}` — цитата с текстом из переменной. */
  quote?: { key: string; label: string };
  /** `{{block.details}}` — таблица «подпись — значение». */
  details?: { label: string; key: string }[];
  /** Строка над заголовком (не редактируется, поддерживает переменные). */
  eyebrow: string;
  /** Превью в списке писем почтового клиента; пусто — тема письма. */
  preheader: string;
  footerNote: string;
  defaultSubject: string;
  defaultTitle: string;
  defaultBody: string;
  /** Полные demo-данные; для варианта «без необязательных» optional-ключи очищаются. */
  sample: (siteUrl: string) => EmailTemplateVars;
};

export const EMAIL_GLOBAL_VARIABLES: EmailVariableDef[] = [{ key: 'site.url', label: 'Адрес сайта' }];

const CUSTOMER_GREETING: EmailVariableDef = {
  key: 'customer.greeting',
  label: 'Обращение «Анна, » (пусто, если имя не указано)',
  optional: true,
};

/** Если строка начинается с пустого обращения, следующий за ним текст пишется с заглавной. */
export const EMAIL_GREETING_KEYS: ReadonlySet<string> = new Set([CUSTOMER_GREETING.key]);

const STAFF_FOOTER = 'Служебное уведомление Wupapa для сотрудников.';

export const EMAIL_NOTIFICATION_EVENTS: EmailNotificationEventDef[] = [
  {
    key: 'designer_invite',
    audience: 'customer',
    label: 'Приглашение дизайнера-партнёра',
    description: 'Дизайнер-партнёр Wupapa пригласил коллегу по email в программу Win‑Win.',
    variables: [
      { key: 'inviter.name', label: 'Кто приглашает' },
      { key: 'invite.ref_code', label: 'Реферальный код' },
      { key: 'invite.url', label: 'Ссылка-приглашение' },
      { key: 'invite.ttl', label: 'Срок действия ссылки' },
    ],
    cta: { label: 'Создать аккаунт по приглашению', urlKey: 'invite.url', withLinkFallback: true },
    details: [
      { label: 'Реферальный код', key: 'invite.ref_code' },
      { label: 'Ссылка действует', key: 'invite.ttl' },
    ],
    eyebrow: 'Приглашение',
    preheader: '{{inviter.name}} приглашает вас в программу Win‑Win как дизайнера-партнёра Wupapa',
    footerNote: 'Если вы не ждали это письмо, просто проигнорируйте его. Ссылка действует только для вашего email.',
    defaultSubject: 'Приглашение стать дизайнером-партнёром Wupapa',
    defaultTitle: 'Вас приглашают в программу Win‑Win',
    defaultBody: [
      '**{{inviter.name}}** приглашает вас присоединиться к программе Win‑Win как дизайнер-партнёр Wupapa.',
      'Дальше три шага: **аккаунт** → **заявка** (анкета и CV в PDF) → **проверка** модератором.',
      'Письмо и ссылка рассчитаны на один email — переслать их другому человеку нельзя.',
      '{{block.details}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'inviter.name': 'Анна Смирнова',
      'invite.ref_code': 'WW-4821',
      'invite.url': `${site}/invite/designer?t=demo`,
      'invite.ttl': DESIGNER_INVITE_TTL_LABEL,
    }),
  },
  {
    key: 'designer_invite_structure_approved',
    audience: 'customer',
    label: 'Перевод в структуру одобрен (приглашённый)',
    description:
      'Администратор одобрил заявку на привязку к команде по приглашению дизайнера-партнёра — письмо приглашённому.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'inviter.name', label: 'Имя пригласившего' },
      { key: 'account.url', label: 'Ссылка на личный кабинет' },
    ],
    cta: { label: 'Открыть личный кабинет', urlKey: 'account.url' },
    details: [{ label: 'Команда', key: 'inviter.name' }],
    eyebrow: 'Программа Win‑Win',
    preheader: 'Заявка на переход в команду одобрена',
    footerNote: 'Вы получили это письмо, потому что приняли приглашение дизайнера-партнёра Wupapa.',
    defaultSubject: 'Переход в команду одобрен — Wupapa',
    defaultTitle: '{{customer.greeting}}заявка одобрена',
    defaultBody: [
      'Администратор одобрил ваш переход в команду **{{inviter.name}}**.',
      '{{block.details}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'inviter.name': 'Игорь Петров',
      'account.url': `${site}/account/team`,
    }),
  },
  {
    key: 'designer_invite_structure_rejected',
    audience: 'customer',
    label: 'Перевод в структуру отклонён (приглашённый)',
    description:
      'Администратор отклонил заявку на привязку к команде по приглашению — письмо приглашённому.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'inviter.name', label: 'Имя пригласившего' },
      { key: 'account.url', label: 'Ссылка на личный кабинет' },
    ],
    cta: { label: 'Открыть личный кабинет', urlKey: 'account.url' },
    details: [{ label: 'Команда', key: 'inviter.name' }],
    eyebrow: 'Программа Win‑Win',
    preheader: 'Заявка на переход в команду отклонена',
    footerNote: 'Вы получили это письмо, потому что приняли приглашение дизайнера-партнёра Wupapa.',
    defaultSubject: 'Переход в команду отклонён — Wupapa',
    defaultTitle: '{{customer.greeting}}заявка отклонена',
    defaultBody: [
      'Администратор отклонил ваш переход в команду **{{inviter.name}}**.',
      'Текущая структура в программе Win‑Win не изменилась.',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'inviter.name': 'Игорь Петров',
      'account.url': `${site}/account/team`,
    }),
  },
  {
    key: 'designer_invite_structure_approved_inviter',
    audience: 'customer',
    label: 'Перевод в структуру одобрен (пригласивший)',
    description:
      'Администратор одобрил заявку на привязку приглашённого к вашей команде — письмо пригласившему.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'invitee.email', label: 'Email приглашённого' },
      { key: 'invitee.name', label: 'Имя приглашённого', optional: true },
      { key: 'account.url', label: 'Ссылка на личный кабинет' },
    ],
    cta: { label: 'Открыть команду', urlKey: 'account.url' },
    details: [
      { label: 'Приглашённый', key: 'invitee.name' },
      { label: 'Email', key: 'invitee.email' },
    ],
    eyebrow: 'Программа Win‑Win',
    preheader: 'Заявка на перевод в вашу команду одобрена',
    footerNote: 'Вы получили это письмо, потому что отправили приглашение дизайнера-партнёра Wupapa.',
    defaultSubject: 'Приглашённый добавлен в вашу команду — Wupapa',
    defaultTitle: '{{customer.greeting}}заявка одобрена',
    defaultBody: [
      'Администратор одобрил перевод **{{invitee.email}}** в вашу команду.',
      '{{block.details}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Игорь, ',
      'invitee.email': 'anna@example.com',
      'invitee.name': 'Анна Смирнова',
      'account.url': `${site}/account/team`,
    }),
  },
  {
    key: 'designer_invite_structure_rejected_inviter',
    audience: 'customer',
    label: 'Перевод в структуру отклонён (пригласивший)',
    description:
      'Администратор отклонил заявку на привязку приглашённого к вашей команде — письмо пригласившему.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'invitee.email', label: 'Email приглашённого' },
      { key: 'invitee.name', label: 'Имя приглашённого', optional: true },
      { key: 'account.url', label: 'Ссылка на личный кабинет' },
    ],
    cta: { label: 'Открыть команду', urlKey: 'account.url' },
    details: [
      { label: 'Приглашённый', key: 'invitee.name' },
      { label: 'Email', key: 'invitee.email' },
    ],
    eyebrow: 'Программа Win‑Win',
    preheader: 'Заявка на перевод в вашу команду отклонена',
    footerNote: 'Вы получили это письмо, потому что отправили приглашение дизайнера-партнёра Wupapa.',
    defaultSubject: 'Перевод приглашённого отклонён — Wupapa',
    defaultTitle: '{{customer.greeting}}заявка отклонена',
    defaultBody: [
      'Администратор отклонил перевод **{{invitee.email}}** в вашу команду.',
      'Структура приглашённого не изменилась.',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Игорь, ',
      'invitee.email': 'anna@example.com',
      'invitee.name': 'Анна Смирнова',
      'account.url': `${site}/account/team`,
    }),
  },
  {
    key: 'partner_approved',
    audience: 'customer',
    label: 'Партнёрство одобрено',
    description: 'Администратор одобрил заявку на статус дизайнера-партнёра Wupapa.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'partner.ref_code', label: 'Реферальный код' },
      { key: 'account.url', label: 'Ссылка на личный кабинет' },
    ],
    cta: { label: 'Открыть личный кабинет', urlKey: 'account.url' },
    details: [{ label: 'Реферальный код', key: 'partner.ref_code' }],
    eyebrow: 'Программа Win‑Win',
    preheader: 'Заявка одобрена. Ваш реферальный код — {{partner.ref_code}}',
    footerNote: 'Вы получили это письмо, потому что подали заявку в программу Win‑Win.',
    defaultSubject: 'Вы стали дизайнером-партнёром Wupapa',
    defaultTitle: '{{customer.greeting}}поздравляем!',
    defaultBody: [
      'Ваша заявка одобрена — теперь вы дизайнер-партнёр Wupapa.',
      '{{block.details}}',
      'Приглашайте дизайнеров-партнёров и отслеживайте доход в личном кабинете.',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'partner.ref_code': 'WW-4821',
      'account.url': `${site}/account/team`,
    }),
  },
  {
    key: 'order_chat_reply',
    audience: 'customer',
    label: 'Ответ менеджера в чате заказа',
    description: 'Менеджер написал клиенту в чат заказа.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'order.id', label: 'Номер заказа' },
      { key: 'chat.snippet', label: 'Текст сообщения' },
      { key: 'chat.url', label: 'Ссылка на чат' },
    ],
    cta: { label: 'Открыть чат', urlKey: 'chat.url' },
    quote: { key: 'chat.snippet', label: 'Цитата сообщения' },
    eyebrow: 'Заказ {{order.id}}',
    preheader: '{{chat.snippet}}',
    footerNote: 'Вы получили это письмо, потому что оформили заказ на Wupapa.',
    defaultSubject: 'Новое сообщение по заказу {{order.id}} — Wupapa',
    defaultTitle: 'Вам ответил менеджер',
    defaultBody: [
      '{{customer.greeting}}в чате по заказу {{order.id}} новое сообщение от менеджера.',
      '{{block.quote}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'order.id': 'c7d2…91af',
      'chat.snippet': 'Добрый день! Диван будет на складе 14 октября, доставку можем назначить на 15-е. Подходит?',
      'chat.url': `${site}/account/orders?tab=work`,
    }),
  },
  {
    key: 'sourcing_chat_reply',
    audience: 'customer',
    label: 'Ответ менеджера в чате заявки на подбор',
    description: 'Менеджер написал клиенту в чат заявки на подбор.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'request.id', label: 'Номер заявки' },
      { key: 'chat.snippet', label: 'Текст сообщения' },
      { key: 'chat.url', label: 'Ссылка на чат' },
    ],
    cta: { label: 'Открыть чат', urlKey: 'chat.url' },
    quote: { key: 'chat.snippet', label: 'Цитата сообщения' },
    eyebrow: 'Заявка на подбор {{request.id}}',
    preheader: '{{chat.snippet}}',
    footerNote: 'Вы получили это письмо, потому что оставили заявку на подбор на Wupapa.',
    defaultSubject: 'Новое сообщение по заявке {{request.id}} — Wupapa',
    defaultTitle: 'Вам ответил менеджер',
    defaultBody: [
      '{{customer.greeting}}в чате по заявке на подбор {{request.id}} новое сообщение от менеджера.',
      '{{block.quote}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'request.id': '3b8e…04d2',
      'chat.snippet': 'Подобрали три варианта обеденного стола под ваш размер — КП уже в заявке.',
      'chat.url': `${site}/account/orders?tab=work`,
    }),
  },
  {
    key: 'product_qa_reply',
    audience: 'customer',
    label: 'Ответ на вопрос о товаре',
    description: 'Магазин ответил покупателю в личной переписке по товару.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'product.title', label: 'Название товара' },
      { key: 'qa.text', label: 'Текст ответа' },
      { key: 'questions.url', label: 'Ссылка на «Мои вопросы»' },
    ],
    cta: { label: 'Открыть переписку', urlKey: 'questions.url' },
    quote: { key: 'qa.text', label: 'Цитата ответа' },
    eyebrow: 'Вопрос о товаре',
    preheader: '{{qa.text}}',
    footerNote: 'Вы получили это письмо, потому что задали вопрос о товаре на Wupapa.',
    defaultSubject: 'Ответ по товару «{{product.title}}» — Wupapa',
    defaultTitle: 'Магазин ответил на ваш вопрос',
    defaultBody: [
      '{{customer.greeting}}ответ по товару **«{{product.title}}»**:',
      '{{block.quote}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'product.title': 'Диван «Эталон»',
      'qa.text': 'Да, чехол съёмный, его можно сдавать в химчистку.',
      'questions.url': `${site}/account/questions`,
    }),
  },
  {
    key: 'product_qa_rejected',
    audience: 'customer',
    label: 'Вопрос о товаре не опубликован',
    description: 'Вопрос покупателя не прошёл модерацию на витрине.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'product.title', label: 'Название товара' },
      { key: 'qa.text', label: 'Текст вопроса' },
      { key: 'questions.url', label: 'Ссылка на «Мои вопросы»' },
    ],
    cta: { label: 'Перейти в «Мои вопросы»', urlKey: 'questions.url' },
    quote: { key: 'qa.text', label: 'Цитата вопроса' },
    eyebrow: 'Вопрос о товаре',
    preheader: 'Вопрос не прошёл модерацию, но магазин может ответить лично',
    footerNote: 'Вы получили это письмо, потому что задали вопрос о товаре на Wupapa.',
    defaultSubject: 'Вопрос по товару «{{product.title}}» не опубликован — Wupapa',
    defaultTitle: 'Вопрос не опубликован',
    defaultBody: [
      '{{customer.greeting}}ваш вопрос по товару **«{{product.title}}»** не прошёл модерацию и не появится на странице товара.',
      '{{block.quote}}',
      'Магазин по-прежнему может ответить вам лично — переписка доступна в разделе «Мои вопросы».',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'product.title': 'Диван «Эталон»',
      'qa.text': 'Можно ли купить дешевле, если без доставки?',
      'questions.url': `${site}/account/questions`,
    }),
  },
  {
    key: 'staff_order_chat_message',
    audience: 'staff',
    label: 'Сообщение клиента в чате заказа',
    description: 'Клиент написал в чат заказа.',
    variables: [
      { key: 'order.id', label: 'Номер заказа' },
      { key: 'chat.snippet', label: 'Текст сообщения' },
      { key: 'admin.url', label: 'Ссылка на заказ в админке' },
    ],
    cta: { label: 'Ответить в админке', urlKey: 'admin.url' },
    quote: { key: 'chat.snippet', label: 'Цитата сообщения' },
    eyebrow: 'Заказ {{order.id}}',
    preheader: '{{chat.snippet}}',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Новое сообщение в чате заказа {{order.id}} — Wupapa',
    defaultTitle: 'Клиент написал в чат',
    defaultBody: ['Клиент написал в чат по заказу {{order.id}}.', '{{block.quote}}', '{{cta.button}}'].join(
      '\n\n',
    ),
    sample: (site) => ({
      'order.id': 'c7d2…91af',
      'chat.snippet': 'Подходит 15-е, после 12:00. Подъём на 4 этаж без лифта.',
      'admin.url': `${site}/admin/orders/demo#order-chat`,
    }),
  },
  {
    key: 'staff_sourcing_chat_message',
    audience: 'staff',
    label: 'Сообщение клиента в чате заявки на подбор',
    description: 'Клиент написал в чат заявки на подбор.',
    variables: [
      { key: 'request.id', label: 'Номер заявки' },
      { key: 'chat.snippet', label: 'Текст сообщения' },
      { key: 'admin.url', label: 'Ссылка на заявку в админке' },
    ],
    cta: { label: 'Ответить в админке', urlKey: 'admin.url' },
    quote: { key: 'chat.snippet', label: 'Цитата сообщения' },
    eyebrow: 'Заявка на подбор {{request.id}}',
    preheader: '{{chat.snippet}}',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Новое сообщение в чате заявки {{request.id}} — Wupapa',
    defaultTitle: 'Клиент написал в чат',
    defaultBody: [
      'Клиент написал в чат по заявке на подбор {{request.id}}.',
      '{{block.quote}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'request.id': '3b8e…04d2',
      'chat.snippet': 'Спасибо! Второй вариант нравится — можно фото в интерьере?',
      'admin.url': `${site}/admin/orders/sourcing/demo`,
    }),
  },
  {
    key: 'staff_support_chat_message',
    audience: 'staff',
    label: 'Сообщение в обращении с сайта',
    description:
      'Посетитель или клиент написал в общий чат поддержки. Получатели: SUPPORT_CHAT_STAFF_EMAIL → ORDER_CHAT_STAFF_EMAIL → assignee → staff с секцией support.',
    variables: [
      { key: 'support.id', label: 'ID обращения' },
      { key: 'support.contact', label: 'Контакт', optional: true },
      { key: 'chat.snippet', label: 'Текст сообщения' },
      { key: 'admin.url', label: 'Ссылка на обращение в админке' },
    ],
    cta: { label: 'Ответить в админке', urlKey: 'admin.url' },
    quote: { key: 'chat.snippet', label: 'Цитата сообщения' },
    eyebrow: 'Обращение {{support.id}}',
    preheader: '{{chat.snippet}}',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Новое сообщение в обращении — Wupapa',
    defaultTitle: 'Новое сообщение в обращении',
    defaultBody: [
      'Сообщение в общем чате поддержки ({{support.contact}}).',
      '{{block.quote}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'support.id': 'c7d2…91af',
      'support.contact': 'Анна',
      'chat.snippet': 'Подскажите срок поставки дивана на заказ.',
      'admin.url': `${site}/admin/support?c=demo`,
    }),
  },
  {
    key: 'support_chat_reply',
    audience: 'customer',
    label: 'Ответ в обращении с сайта',
    description: 'Менеджер ответил в общем чате поддержки (если указан email).',
    variables: [
      CUSTOMER_GREETING,
      { key: 'chat.snippet', label: 'Текст ответа' },
      { key: 'chat.url', label: 'Ссылка на чат на сайте' },
    ],
    cta: { label: 'Открыть чат', urlKey: 'chat.url' },
    quote: { key: 'chat.snippet', label: 'Цитата ответа' },
    eyebrow: 'Поддержка Wupapa',
    preheader: '{{chat.snippet}}',
    footerNote: 'Если вы не оставляли обращение — просто проигнорируйте письмо.',
    defaultSubject: 'Ответ поддержки Wupapa',
    defaultTitle: 'Вам ответили в чате',
    defaultBody: [
      '{{customer.greeting}}менеджер ответил в чате на сайте.',
      '{{block.quote}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'chat.snippet': 'Срок поставки — 4–6 недель. Можем уточнить по конкретной модели.',
      'chat.url': `${site}/?support=open`,
    }),
  },
  {
    key: 'staff_order_submitted',
    audience: 'staff',
    label: 'Новый заказ на согласование',
    description: 'Клиент отправил заказ на согласование.',
    variables: [
      { key: 'order.id', label: 'Номер заказа' },
      { key: 'order.status', label: 'Статус заказа' },
      { key: 'admin.url', label: 'Ссылка на заказ в админке' },
    ],
    cta: { label: 'Открыть заказ', urlKey: 'admin.url' },
    details: [
      { label: 'Заказ', key: 'order.id' },
      { label: 'Статус', key: 'order.status' },
    ],
    eyebrow: 'Новый заказ',
    preheader: 'Заказ {{order.id}} ждёт согласования',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Новая заявка на заказ {{order.id}} — Wupapa',
    defaultTitle: 'Заказ {{order.id}} ждёт согласования',
    defaultBody: [
      'Клиент отправил заказ на согласование. Проверьте состав заказа в админке.',
      '{{block.details}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'order.id': 'c7d2…91af',
      'order.status': 'На согласовании',
      'admin.url': `${site}/admin/orders/demo`,
    }),
  },
  {
    key: 'staff_sourcing_submitted',
    audience: 'staff',
    label: 'Новая заявка на подбор',
    description: 'Клиент отправил заявку на подбор.',
    variables: [
      { key: 'request.id', label: 'Номер заявки' },
      { key: 'request.title', label: 'Тема заявки' },
      { key: 'admin.url', label: 'Ссылка на заявку в админке' },
    ],
    cta: { label: 'Открыть заявку', urlKey: 'admin.url' },
    details: [
      { label: 'Заявка', key: 'request.id' },
      { label: 'Тема', key: 'request.title' },
    ],
    eyebrow: 'Новая заявка на подбор',
    preheader: '{{request.id}}: {{request.title}}',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Новая заявка на подбор {{request.id}} — Wupapa',
    defaultTitle: 'Клиент ждёт подбора',
    defaultBody: ['Клиент отправил заявку на подбор.', '{{block.details}}', '{{cta.button}}'].join('\n\n'),
    sample: (site) => ({
      'request.id': '3b8e…04d2',
      'request.title': 'Обеденный стол 180×90, дуб',
      'admin.url': `${site}/admin/orders/sourcing/demo`,
    }),
  },
  {
    key: 'ddp_quote_received',
    audience: 'customer',
    label: 'Запрос на расчёт DDP принят',
    description: 'Клиент запросил расчёт DDP по товару каталога.',
    variables: [
      CUSTOMER_GREETING,
      { key: 'request.id', label: 'Номер запроса' },
      { key: 'product.name', label: 'Товар' },
      { key: 'variant.label', label: 'Вариант' },
      { key: 'market.label', label: 'Страна' },
      { key: 'destination', label: 'Город назначения' },
      { key: 'account.url', label: 'Ссылка в личный кабинет' },
    ],
    cta: { label: 'Статус запроса', urlKey: 'account.url' },
    details: [
      { label: 'Товар', key: 'product.name' },
      { label: 'Вариант', key: 'variant.label' },
      { label: 'Страна', key: 'market.label' },
      { label: 'Город', key: 'destination' },
    ],
    eyebrow: 'Расчёт DDP',
    preheader: 'Запрос на расчёт DDP {{request.id}} принят',
    footerNote: 'Вы получили это письмо, потому что запросили расчёт DDP на Wupapa.',
    defaultSubject: 'Запрос на расчёт DDP принят — Wupapa',
    defaultTitle: '{{customer.greeting}}запрос на расчёт принят',
    defaultBody: [
      'Мы приняли запрос на расчёт DDP. Менеджер посчитает поставку и ответит в личном кабинете.',
      '{{block.details}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'customer.greeting': 'Анна, ',
      'request.id': '3b8e…04d2',
      'product.name': 'Диван «Эталон»',
      'variant.label': '2400×1200',
      'market.label': 'Казахстан',
      'destination': 'Алматы',
      'account.url': `${site}/account/orders?tab=work`,
    }),
  },
  {
    key: 'staff_ddp_quote_submitted',
    audience: 'staff',
    label: 'Новый запрос на расчёт DDP',
    description: 'Клиент запросил расчёт DDP по товару каталога. Это не заявка на подбор.',
    variables: [
      { key: 'request.id', label: 'Номер запроса' },
      { key: 'request.kind', label: 'Тип запроса' },
      { key: 'product.name', label: 'Товар' },
      { key: 'variant.label', label: 'Вариант' },
      { key: 'market.label', label: 'Страна' },
      { key: 'destination', label: 'Город назначения' },
      { key: 'admin.url', label: 'Ссылка на запрос в админке' },
      { key: 'product.url', label: 'Ссылка на товар' },
    ],
    cta: { label: 'Открыть расчёт', urlKey: 'admin.url' },
    details: [
      { label: 'Тип', key: 'request.kind' },
      { label: 'Товар', key: 'product.name' },
      { label: 'Вариант', key: 'variant.label' },
      { label: 'Страна', key: 'market.label' },
      { label: 'Город', key: 'destination' },
    ],
    eyebrow: 'Запрос на расчёт DDP',
    preheader: 'Расчёт DDP {{request.id}}: {{product.name}}',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Запрос на расчёт DDP {{request.id}} — Wupapa',
    defaultTitle: 'Клиент ждёт расчёт DDP',
    defaultBody: [
      'Клиент запросил расчёт DDP по товару из каталога.',
      '{{block.details}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'request.id': '3b8e…04d2',
      'request.kind': 'Расчёт DDP',
      'product.name': 'Диван «Эталон»',
      'variant.label': '2400×1200',
      'market.label': 'Казахстан',
      'destination': 'Алматы',
      'admin.url': `${site}/admin/orders/sourcing/demo`,
      'product.url': `${site}/product/divan-etalon?v=demo`,
    }),
  },
  {
    key: 'staff_china_tour_application',
    audience: 'staff',
    label: 'Новая заявка на тур в Китай',
    description: 'Клиент подал заявку на участие в туре.',
    variables: [
      { key: 'tour.title', label: 'Название тура' },
      { key: 'applicant.name', label: 'Имя заявителя', optional: true },
      { key: 'applicant.contact', label: 'Контакт заявителя', optional: true },
      { key: 'admin.url', label: 'Ссылка на заявки в админке' },
    ],
    cta: { label: 'Открыть заявки', urlKey: 'admin.url' },
    details: [
      { label: 'Тур', key: 'tour.title' },
      { label: 'Заявитель', key: 'applicant.name' },
      { label: 'Контакт', key: 'applicant.contact' },
    ],
    eyebrow: 'Заявка на тур',
    preheader: 'Новая заявка: {{tour.title}}',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Новая заявка на тур «{{tour.title}}» — Wupapa',
    defaultTitle: 'Клиент хочет в тур',
    defaultBody: ['Поступила заявка на участие в туре.', '{{block.details}}', '{{cta.button}}'].join(
      '\n\n',
    ),
    sample: (site) => ({
      'tour.title': 'Фабрики Гуанчжоу · март',
      'applicant.name': 'Анна Смирнова',
      'applicant.contact': 'anna@example.com',
      'admin.url': `${site}/admin/tours/applications`,
    }),
  },
  {
    key: 'staff_china_tour_review',
    audience: 'staff',
    label: 'Новый отзыв о туре в Китай',
    description: 'Участник отправил отзыв — ждёт модерации.',
    variables: [
      { key: 'tour.title', label: 'Название тура' },
      { key: 'author.name', label: 'Имя автора', optional: true },
      { key: 'author.contact', label: 'Контакт автора', optional: true },
      { key: 'review.rating', label: 'Оценка', optional: true },
      { key: 'review.body', label: 'Текст отзыва' },
      { key: 'admin.url', label: 'Ссылка на отзывы в админке' },
    ],
    cta: { label: 'Открыть отзывы', urlKey: 'admin.url' },
    quote: { key: 'review.body', label: 'Цитата отзыва' },
    details: [
      { label: 'Тур', key: 'tour.title' },
      { label: 'Автор', key: 'author.name' },
      { label: 'Контакт', key: 'author.contact' },
      { label: 'Оценка', key: 'review.rating' },
    ],
    eyebrow: 'Отзыв о туре',
    preheader: 'Новый отзыв: {{tour.title}}',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Новый отзыв о туре «{{tour.title}}» — Wupapa',
    defaultTitle: 'Отзыв на модерации',
    defaultBody: [
      'Участник оставил отзыв о туре.',
      '{{block.details}}',
      '{{block.quote}}',
      '{{cta.button}}',
    ].join('\n\n'),
    sample: (site) => ({
      'tour.title': 'Фабрики Гуанчжоу · март',
      'author.name': 'Анна Смирнова',
      'author.contact': 'anna@example.com',
      'review.rating': '5/5',
      'review.body': 'Отличная программа, фабрики подобраны точно.',
      'admin.url': `${site}/admin/tours/reviews?status=PENDING`,
    }),
  },
  {
    key: 'staff_product_qa_question',
    audience: 'staff',
    label: 'Новый вопрос о товаре',
    description: 'Покупатель задал вопрос на странице товара.',
    variables: [
      { key: 'product.title', label: 'Название товара' },
      { key: 'qa.topic', label: 'Тема вопроса' },
      { key: 'qa.author', label: 'Автор вопроса' },
      { key: 'qa.text', label: 'Текст вопроса' },
      { key: 'admin.url', label: 'Ссылка на товар в админке' },
      { key: 'product.url', label: 'Ссылка на товар на витрине' },
    ],
    cta: { label: 'Ответить в админке', urlKey: 'admin.url' },
    quote: { key: 'qa.text', label: 'Цитата вопроса' },
    details: [
      { label: 'Товар', key: 'product.title' },
      { label: 'Тема', key: 'qa.topic' },
      { label: 'Автор', key: 'qa.author' },
    ],
    eyebrow: 'Вопрос о товаре',
    preheader: '{{qa.text}}',
    footerNote: STAFF_FOOTER,
    defaultSubject: 'Новый вопрос по товару: {{product.title}} — Wupapa',
    defaultTitle: 'Новый вопрос покупателя',
    defaultBody: [
      '{{block.details}}',
      '{{block.quote}}',
      '{{cta.button}}',
      'Товар на витрине: {{product.url}}',
    ].join('\n\n'),
    sample: (site) => ({
      'product.title': 'Диван «Эталон»',
      'qa.topic': 'Уход за тканью',
      'qa.author': 'Анна С.',
      'qa.text': 'Чехол съёмный? Можно ли его стирать?',
      'admin.url': `${site}/admin/catalog/products/demo`,
      'product.url': `${site}/product/divan-etalon`,
    }),
  },
];

const EVENTS_BY_KEY = new Map(EMAIL_NOTIFICATION_EVENTS.map((e) => [e.key, e]));

export function isEmailNotificationEventKey(value: string): value is EmailNotificationEventKey {
  return EVENTS_BY_KEY.has(value as EmailNotificationEventKey);
}

export function getEmailNotificationEventDef(key: EmailNotificationEventKey): EmailNotificationEventDef {
  const def = EVENTS_BY_KEY.get(key);
  if (!def) throw new Error(`Unknown email notification event: ${key}`);
  return def;
}

/** Блоки, которые можно вставить в текст письма этого события. */
export function eventSnippets(def: EmailNotificationEventDef): { key: EmailSnippetKey; label: string }[] {
  const out: { key: EmailSnippetKey; label: string }[] = [
    { key: 'cta.button', label: `Кнопка «${def.cta.label}»` },
  ];
  if (def.quote) out.push({ key: 'block.quote', label: def.quote.label });
  if (def.details?.length) {
    out.push({ key: 'block.details', label: `Таблица: ${def.details.map((d) => d.label).join(', ')}` });
  }
  return out;
}

export function defaultTemplate(def: EmailNotificationEventDef): { subject: string; title: string; body: string } {
  return { subject: def.defaultSubject, title: def.defaultTitle, body: def.defaultBody };
}

export function customerGreeting(name: string | null | undefined): string {
  return name?.trim() ? `${name.trim()}, ` : '';
}
