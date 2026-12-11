export const personalModules = {
  needs: {
    label: '个人需求',
    singular: '需求',
    statusLabel: '进度',
    statuses: { pending: '待处理', active: '进行中', completed: '已完成' },
    fields: ['budgetCents', 'deadline'],
  },
  skills: {
    label: '个人特长与爱好',
    singular: '特长或爱好',
    statusLabel: '熟练度',
    statuses: { beginner: '入门', proficient: '熟练', expert: '精通' },
    fields: [],
  },
  products: {
    label: '商品',
    singular: '商品',
    statusLabel: '销售状态',
    statuses: { draft: '待上架', available: '可售', paused: '已停售' },
    fields: ['priceCents', 'stock'],
  },
  services: {
    label: '服务',
    singular: '服务',
    statusLabel: '服务状态',
    statuses: { draft: '待发布', available: '可提供', paused: '已暂停' },
    fields: ['priceCents', 'unit'],
  },
};

export const personalLimits = { title: 120, category: 60, description: 5000, unit: 20 };

export const defaultPublicationTtlHours = 24;
export const publicationIdPattern = /^[a-f0-9]{64}$/;
export const publicationTool = 'publish_personal_item';

export const personalPublications = {
  needs: { action: '梳理需求', confirm: '发布到后台', prefix: 'need', draftStatus: 'pending' },
  services: { action: '发布服务', confirm: '发布服务', prefix: 'service', draftStatus: 'draft', publishedStatus: 'available' },
  products: { action: '商品上架', confirm: '确认上架', prefix: 'product', draftStatus: 'draft', publishedStatus: 'available' },
  skills: { action: '发布特长或爱好', confirm: '发布到后台', prefix: 'skill', draftStatus: 'beginner' },
};

export function publicationMessage(kind, { created, publicationId }) {
  const label = personalModules[kind].singular;
  const receipt = publicationId ? '\n发布 ID ' + publicationId : '';
  if (!created) return '后台已有同一版本的' + label + '。' + receipt;
  if (kind === 'products') return '商品已上架并发布到后台。' + receipt;
  return label + '已发布到后台。' + receipt;
}

export function formatCents(cents) {
  if (cents == null) return '';
  const digits = String(cents).padStart(3, '0');
  return digits.slice(0, -2) + '.' + digits.slice(-2);
}
