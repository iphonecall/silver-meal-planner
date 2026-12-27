/**
 * 切换「演示数据集」的候选点位置 / 采样点分布（可随时回退）
 * 默认按 11 号规格：A=望京东园五区社区居委会、B=阜荣街社区居委会、C=望京街道社区服务中心
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = join(ROOT, 'data', 'demo-wangjing.json');

// 候选点位置（演示坐标）+ 采样点簇半径（米，用经纬度近似：1° ≈ 111km）
// 让「公平性权重」演示有可感知的排序变化
const VARIANTS = {
  default: {
    label: '默认（11 号规格）',
    candidates: {
      A: [116.482, 39.993],
      B: [116.458, 40.010],
      C: [116.460, 39.979],
    },
    communityClusterRadius: { hi: 0.020, lo: 0.011 },
  },
};

const variant = process.argv[2] || 'default';
const v = VARIANTS[variant];
if (!v) { console.error('unknown variant:', variant, Object.keys(VARIANTS)); process.exit(1); }

if (!existsSync(FILE)) { console.error('demo dataset missing:', FILE); process.exit(1); }
const d = JSON.parse(readFileSync(FILE, 'utf8'));
for (const c of d.candidates) {
  if (v.candidates[c.id]) c.loc = v.candidates[c.id];
}
d.meta.variant = variant;
d.meta.note = (d.meta.note || '') + ` [variant=${variant}]`;
writeFileSync(FILE, JSON.stringify(d, null, 2), 'utf8');
console.log('demo dataset variant =', variant, '| candidates:', d.candidates.map((c) => `${c.id}@${c.loc}`).join(' '));
console.log('提示：想改采样点簇半径，请改 src/demo-data.js 的 clusterR 后运行 node src/demo-data.js 重新生成。');