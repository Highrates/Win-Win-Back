import type { AdminSectionId } from './constants';
import type { AdminNavLabelKey } from './nav-manifest';

const LABELS_RU: Record<AdminSectionId, string> = {
  dashboard: 'Дашборд',
  catalog: 'Каталог',
  brands: 'Бренды',
  orders: 'Заказы',
  support: 'Обращения',
  applications: 'Взаимодействия',
  clients: 'Пользователи',
  objects: 'Медиафайлы',
  blog: 'Блог',
  tours: 'Туры в Китай',
  journal: 'Журнал',
  settings: 'Настройки',
  assistant: 'Ассистент',
};

const LABELS_ZH: Record<AdminSectionId, string> = {
  dashboard: '仪表板',
  catalog: '目录',
  brands: '品牌',
  orders: '订单',
  support: '咨询',
  applications: '互动',
  clients: '用户',
  objects: '媒体文件',
  blog: '博客',
  tours: '中国游学',
  journal: '日志',
  settings: '设置',
  assistant: '助手',
};

const NAV_EXTRA_RU: Record<Exclude<AdminNavLabelKey, AdminSectionId>, string> = {
  products: 'Товары',
  categories: 'Категории',
  collections: 'Коллекции',
  contextTags: 'Контекстные теги',
  productSets: 'Наборы',
  questions: 'Публичные чаты',
  pricing: 'Ценообразование',
  staff: 'Сотрудники',
  userGroups: 'Группы пользователей',
  referrals: 'Реферальная программа',
  site: 'Настройки сайта',
  emailNotifications: 'Email-уведомления',
};

const NAV_EXTRA_ZH: Record<Exclude<AdminNavLabelKey, AdminSectionId>, string> = {
  products: '商品',
  categories: '类别',
  collections: '集合',
  contextTags: '上下文标签',
  productSets: '套装',
  questions: '公开聊天',
  pricing: '定价',
  staff: '员工',
  userGroups: '用户组',
  referrals: '推荐计划',
  site: '网站设置',
  emailNotifications: '邮件通知',
};

export function adminSectionLabel(
  id: AdminSectionId,
  locale: 'ru' | 'zh' = 'ru',
): string {
  return locale === 'zh' ? LABELS_ZH[id] : LABELS_RU[id];
}

export function adminNavLabel(labelKey: AdminNavLabelKey, locale: 'ru' | 'zh' = 'ru'): string {
  if (labelKey in LABELS_RU) {
    return adminSectionLabel(labelKey as AdminSectionId, locale);
  }
  const extra = locale === 'zh' ? NAV_EXTRA_ZH : NAV_EXTRA_RU;
  return extra[labelKey as Exclude<AdminNavLabelKey, AdminSectionId>];
}

export function adminSectionCatalog(locale: 'ru' | 'zh' = 'ru'): Array<{ id: AdminSectionId; label: string }> {
  return (Object.keys(LABELS_RU) as AdminSectionId[]).map((id) => ({
    id,
    label: adminSectionLabel(id, locale),
  }));
}
