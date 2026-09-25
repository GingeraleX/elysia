import type { FollowUpVocabulary } from "../follow-up";
import { anyOf } from "./pattern";

/** Chinese writes no spaces, so `\b` would never match. */
const NO_BOUNDARIES = { boundaries: false } as const;

const PRESENTATION_VERBS = [
  "显示",
  "展示",
  "呈现",
  "格式化",
  "转换",
  "变成",
  "列出",
  "列表",
  "总结",
  "导出",
  "翻译",
  "生成",
  "创建",
  "排列",
  "做成",
  "可视化",
];

const REFERENCES = [
  "它们",
  "他们",
  "这些",
  "那些",
  "这个",
  "那个",
  "它",
  "刚才",
  "你说",
  "说过",
  "上面",
  "之前",
  "前面",
];

const vocabulary: FollowUpVocabulary = {
  reference: anyOf(REFERENCES, NO_BOUNDARIES),
  transform: anyOf(PRESENTATION_VERBS, NO_BOUNDARIES),
  extend: anyOf(["那", "呢", "还有", "另外", "此外", "关于", "再"], NO_BOUNDARIES),
};

export default vocabulary;
