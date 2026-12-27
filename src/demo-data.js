/**
 * demo-data.js — 生成「望京街道」演示数据集（无 Key 时的预计算结果）
 *
 * ！！红线声明 ！！
 * 本文件里所有「老人数 / 户数 / 占比」都是 **估算演示值**，用于在没有任何 Key 的情况下
 * 让产品完整跑通、界面可点。它们 **不是** 统计普查数据，页面上会一直带「估算」标签。
 * 真实数字必须来自：
 *   ① 七普 2020 街道级公开汇总 → ② 区/市统计年鉴 → ③ 代理指标（小区户数×户均人口×老龄化率）
 * 见 config/audit.config.json 的 population_chain 与页面「口径与局限」。
 *
 * 数据是确定性生成的（固定种子），多次运行结果一致 —— 便于复现与截图。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = join(__dirname, '..', 'data');
export const DEMO_FILE = join(DATA_DIR, 'demo-wangjing.json');

/** 固定种子伪随机（mulberry32），保证同输入同输出 */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CENTER = [116.470, 39.992]; // 望京街道办事处 近似坐标（演示用，真实由地理编码取）

/** 望京街道社区（演示用社区名） */
const COMMUNITIES = [
  '望京东园五区社区', '阜荣街社区', '望京西园四区社区', '望京花园社区', '南湖东园社区',
  '南湖西园社区', '望京新城社区', '望花路西里社区', '夏都雅园社区', '宝星社区',
];
/** 现有助餐点（演示用名称 + 坐标） */
const EXISTING = [
  { name: '望京街道老年（幸福）食堂', keywords: '幸福食堂', type: '养老助餐', addr: '望京西园四区', loc: [116.462, 39.996], hi: true },
  { name: '望京花园社区老年餐桌', keywords: '老年助餐点', type: '社区餐桌', addr: '望京花园社区', loc: [116.475, 39.987] },
  { name: '南湖东园社区食堂', keywords: '社区食堂', type: '社区食堂', addr: '南湖东园', loc: [116.479, 39.999] },
  { name: '阜荣街社区老年助餐点', keywords: '老年助餐点', type: '养老助餐', addr: '阜荣街社区', loc: [116.486, 39.976] },
  { name: '望京新城社区食堂', keywords: '社区食堂', type: '社区食堂', addr: '望京新城', loc: [116.455, 39.982] },
];
/** 候选点（用户可改可删） */
const CANDIDATES = [
  { id: 'A', name: '望京东园五区社区居委会', loc: [116.482, 39.993], community: '望京东园五区社区' },
  { id: 'B', name: '阜荣街社区居委会', loc: [116.459, 40.004], community: '阜荣街社区' },
  { id: 'C', name: '望京街道社区服务中心', loc: [116.460, 39.979], community: '望京西园四区社区' },
];

export function buildDemoData() {
  const rnd = mulberry32(20261226);
  // 演示设定：高需求社区（阜荣街 / 望京西园四区）户数×1.8、特殊困难老人占比高 —— 让「公平性权重」演示有可感知的排序变化。
  // 注意：这是演示数据的设定，不是真实数据；页面有「演示数据·估算」标注。
  const HI = new Set(['阜荣街社区', '望京西园四区社区']);

  // ---- 采样点：每个社区 3–5 个小区/居委会，坐标围绕中心散开 ----
  const communities = COMMUNITIES.map((name) => {
    const n = 3 + Math.floor(rnd() * 3);
    const points = [];
    // 两个「高需求社区」簇放远一点，其余社区簇放近一点（→ 有缺口 + 有 Δ + 公平性可演示）
    const hiCluster = name === '阜荣街社区' || name === '望京西园四区社区';
    const clusterAng = (COMMUNITIES.indexOf(name) * 2.1) % (Math.PI * 2);
    const clusterR = hiCluster ? 0.021 + rnd() * 0.004 : 0.010 + rnd() * 0.006;
    const cx = CENTER[0] + Math.cos(clusterAng) * clusterR;
    const cy = CENTER[1] + Math.sin(clusterAng) * clusterR * 0.78;
    for (let k = 0; k < n; k++) {
      const sAng = rnd() * Math.PI * 2;
      const sR = rnd() * 0.004;
      const loc = [+(cx + Math.cos(sAng) * sR).toFixed(6), +(cy + Math.sin(sAng) * sR).toFixed(6)];
      const households = 300 + Math.floor(rnd() * 700);          // 估算演示值
      // 「仪式化」的户数：高需求社区（hiCluster）户数给得更大，用于演示「公平性权重拉高 → 排序变」
      // （注意：这是演示数据的设定，不是真实数据；页面会有「演示数据·估算」标注）
      const hh = hiCluster ? households + 400 : households;
      points.push({
        name: `${name}小区${k + 1}`,
        loc,
        households: hiCluster ? Math.round(hh * 1.8) : hh,
        is_estimate: true,
        source: '演示数据·估算（代理指标：小区户数×户均人口×老龄化率）',
      });
    }
    return {
      name,
      points,
      // 社区公平性占比（高龄/独居/低保等特殊困难老年人占比）—— 估算演示值
      // 带「被漏掉的高需求社区」：阜荣街 / 望京西园四区 明显偏高（用于演示公平性权重）
      equity_ratio: +((name === '阜荣街社区' || name === '望京西园四区社区') ? 0.72 + rnd() * 0.1 : 0.10 + rnd() * 0.10).toFixed(4),
      is_estimate: true,
    };
  });

  return {
    schema: 'demo-dataset/v1',
    meta: {
      street: '望京街道',
      city: '北京市',
      district: '朝阳区',
      center: CENTER,
      center_hint: '望京街道办事处',
      generated_at: new Date().toISOString(),
      source: '演示数据集（无 Key 时用于跑通产品）',
      is_estimate: true,
      note: '所有老人数/户数/占比均为估算演示值，不得当作普查数据引用。',
    },
    // hi=true 的现有助餐点放在「高需求社区」簇内（演示设定：让它已覆盖掉高需求社区 → 公平性权重拉高后 B 名次上升）
    existing: EXISTING.map((e, i) => ({ ...e, id: `e${i + 1}`, loc: e.hi ? [116.458, 40.009] : e.loc })),
    candidates: CANDIDATES,
    communities,
    // 步行判定（分钟）—— 演示模式用「直线距离/72m每分钟 × 1.3 绕行系数」近似，不是高德实测
    walk_estimate: { speed_m_per_min: 72, detour_factor: 1.3 },
    weather: { city: '110105', weather: '晴', temperature: '6', windpower: '≤3级', reporttime: '演示数据' },
  };
}

export function ensureDemoFile({ force = false } = {}) {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(DEMO_FILE) || force) {
    const data = buildDemoData();
    writeFileSync(DEMO_FILE, JSON.stringify(data, null, 2), 'utf8');
    return data;
  }
  return JSON.parse(readFileSync(DEMO_FILE, 'utf8'));
}

/** 读取演示数据集（自动生成一次） */
export function loadDemoData() {
  try {
    return ensureDemoFile();
  } catch (e) {
    return buildDemoData();
  }
}

if (process.argv[1] && process.argv[1].endsWith('demo-data.js')) {
  const d = ensureDemoFile({ force: true });
  console.log('demo dataset written:', DEMO_FILE, 'communities:', d.communities.length);
}