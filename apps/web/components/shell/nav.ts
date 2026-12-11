import type { Permission } from '@yangbenbu/shared';
import {
  CalendarDays,
  ClipboardList,
  FileText,
  KanbanSquare,
  KeyRound,
  LineChart,
  MessageCircle,
  Network,
  ScrollText,
  ShieldAlert,
  Settings2,
  Users,
  UserCog,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** 未設定代表所有登入者都可以看到 */
  permission?: Permission;
  /** 尚未開發的功能顯示預計的開發階段 */
  phase?: number;
  /** 顯示待處理數量的徽章 */
  badge?: 'securityAlerts';
}

export const NAV_SECTIONS: { title?: string; items: NavItem[] }[] = [
  {
    items: [
      { href: '/board', label: '今日看板', icon: KanbanSquare, permission: 'board:read' },
      { href: '/patients', label: '病患', icon: Users, permission: 'patient:read' },
      { href: '/appointments', label: '預約', icon: CalendarDays, permission: 'appointment:read' },
      { href: '/follow-ups', label: '診後追蹤', icon: ClipboardList, permission: 'follow_up:read' },
      { href: '/reports', label: '報表', icon: LineChart, permission: 'report:read' },
    ],
  },
  {
    title: '管理',
    items: [
      {
        href: '/settings/clinic',
        label: '診所設定',
        icon: Settings2,
        permission: 'settings:manage',
      },
      {
        href: '/settings/templates',
        label: '問卷與方案範本',
        icon: FileText,
        permission: 'settings:manage',
      },
      {
        href: '/settings/line',
        label: 'LINE 設定與訊息',
        icon: MessageCircle,
        permission: 'settings:manage',
      },
      {
        href: '/settings/integration',
        label: '資料介接',
        icon: Network,
        permission: 'integration:manage',
      },
      { href: '/settings/staff', label: '員工帳號', icon: UserCog, permission: 'staff:manage' },
      {
        href: '/security-alerts',
        label: '安全告警',
        icon: ShieldAlert,
        permission: 'audit:read',
        badge: 'securityAlerts',
      },
      { href: '/audit', label: '稽核紀錄', icon: ScrollText, permission: 'audit:read' },
      { href: '/settings/security', label: '帳號安全', icon: KeyRound },
    ],
  },
];
