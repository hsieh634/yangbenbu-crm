import type { Metadata } from 'next';
import { TrialGuide } from './trial-guide';

export const metadata: Metadata = {
  title: '試用指南',
  description: '依角色分段的測試情境，約 40 分鐘即可走完養本簿的主要流程。',
};

export default function GuidePage() {
  return <TrialGuide />;
}
