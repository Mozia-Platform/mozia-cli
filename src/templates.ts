export type AppTemplateId = 'blank' | 'blog' | 'chat' | 'ecommerce' | 'social';

export interface AppTemplatePreset {
  id: AppTemplateId;
  name: string;
  description: string;
  collections: string[];
}

export const APP_TEMPLATES: AppTemplatePreset[] = [
  {
    id: 'blank',
    name: 'Blank',
    description: 'Start from scratch',
    collections: [],
  },
  {
    id: 'blog',
    name: 'Blog',
    description: 'Posts and comments',
    collections: ['posts', 'comments'],
  },
  {
    id: 'chat',
    name: 'Chat',
    description: 'Rooms, messages, and members',
    collections: ['rooms', 'messages', 'members'],
  },
  {
    id: 'ecommerce',
    name: 'E-commerce',
    description: 'Products, orders, and order items',
    collections: ['products', 'orders', 'order_items'],
  },
  {
    id: 'social',
    name: 'Social Network',
    description: 'Profiles, posts, comments, likes, and follows',
    collections: ['profiles', 'posts', 'comments', 'likes', 'follows'],
  },
];

export function findAppTemplate(templateId: string): AppTemplatePreset | undefined {
  return APP_TEMPLATES.find((template) => template.id === templateId);
}
