/**
 * `src/executor.ts` 里 isChainInput 的同构副本（那边在执行器里，薄入口导不进来）；tests 里有逐例对照。
 * 薄 CLI 的快路径和 `code` 的桥接层共用这一份，别再各抄一遍。
 */
export const CHAIN_INPUT_RE = /\s&&\s|\|\|\s|\s;\s|;\s|\s,\s|\s\+\s|\s->\s/;

/** 这串输入在完整路由眼里是不是一条命令链（而不是一条命令） */
export function looksLikeChain(input: string): boolean {
  return CHAIN_INPUT_RE.test(input);
}
