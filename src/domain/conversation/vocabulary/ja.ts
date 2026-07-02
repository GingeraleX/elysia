import type { FollowUpVocabulary } from "../follow-up";
import { anyOf } from "./pattern";

/** Japanese writes no spaces, so `\b` would never match. */
const NO_BOUNDARIES = { boundaries: false } as const;

const PRESENTATION_VERBS = [
  "表示",
  "見せ",
  "表し",
  "変換",
  "並べ",
  "一覧",
  "リスト",
  "まとめ",
  "表に",
  "カード",
  "製品として",
  "整形",
  "書き出",
  "翻訳",
  "生成",
  "作成",
];

const REFERENCES = [
  "言いました",
  "言った",
  "おっしゃ",
  "先ほど",
  "先程",
  "さきほど",
  "さっき",
  "上記",
  "前の",
  "それ",
  "これ",
  "あれ",
];

const vocabulary: FollowUpVocabulary = {
  reference: anyOf(REFERENCES, NO_BOUNDARIES),
  transform: anyOf(PRESENTATION_VERBS, NO_BOUNDARIES),
  extend: anyOf(
    ["については", "それから", "もっと", "また", "さらに", "では", "に関して"],
    NO_BOUNDARIES,
  ),
};

export default vocabulary;
