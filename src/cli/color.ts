/**
 * 颜色跟着输出流走（#581）：接终端才带色，接管道或文件不带；`NO_COLOR` 关、`FORCE_COLOR` 开。
 *
 * 框架的格式化器不做这个判断——不传 color 就默认带色。以前文本输出一律 `color: true`，
 * agent 调 CLI 时 stdout 都是管道，于是每个键名都裹了一层转义：默认快照 41–55% 的 token 花在这上面，
 * 设了 `NO_COLOR=1` 也照样输出。
 *
 * 单独成一个模块：十几个测试文件把 `output.js` 整个替换成一份固定导出的桩，
 * 从那里导出新函数、再让路由去引用，那些桩就会报「不是函数」。
 */
export function wantsColor(stream: { isTTY?: boolean } | undefined): boolean {
  // FORCE_COLOR 有值时以它为准（0 关，其余开），优先于 NO_COLOR
  const force = process.env.FORCE_COLOR;
  if (typeof force === 'string' && force !== '') return force !== '0';
  // NO_COLOR：出现且不是空串就关，不看它的值
  if (process.env.NO_COLOR) return false;
  return stream?.isTTY === true;
}
