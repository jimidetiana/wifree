// 个人信息：只存个人端 app_settings.profile，精确地址在 addresses 里单独存。
// 隐私口径：电话/邮箱/精确地址不进共享池摘要；发布只带联系方式类型，
// 原文在选定后经联系方式互换（与协议 v2 一致）。助手可读（主人自己的数据）。
import { field, httpUrl, InputError } from '@wifree/shared/validation.js';

export const emptyProfile = {
  name: '', displayName: '', phone: '', email: '', website: '', bio: '', region: '',
};

export function normalizeProfile(input = {}) {
  const body = input ?? {};
  const email = field(body.email, '邮箱', 200);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new InputError('邮箱格式不正确。');
  const phone = field(body.phone, '电话', 30);
  if (phone && !/^[+\d][\d\s-]{4,29}$/.test(phone)) throw new InputError('电话格式不正确。');
  const website = field(body.website, '个人网址', 500);
  if (website) httpUrl(website, '个人网址');
  return {
    name: field(body.name, '姓名', 60),
    displayName: field(body.displayName, '称呼', 60),
    phone,
    email,
    website,
    bio: field(body.bio, '简介', 500),
    region: field(body.region, '所在地区', 80),
  };
}

export function parseProfile(raw) {
  if (!raw) return { ...emptyProfile };
  try { return normalizeProfile(JSON.parse(raw)); } catch { return { ...emptyProfile }; }
}

// 发布/邀请时可复用的联系方式（原文只在选定后互换，不进公开摘要）。
export function profileContacts(profile) {
  const contacts = [];
  if (profile?.email) contacts.push({ type: 'email', value: profile.email });
  if (profile?.website) contacts.push({ type: 'website', value: profile.website });
  return contacts;
}
