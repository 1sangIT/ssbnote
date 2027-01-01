import { describe, expect, it } from 'vitest';
import type { TextObject } from '../src/core/model';
import { layoutStyledLines, parseInline, stripInline, toggleInline, type InlineMark } from '../src/render/text';

const show = (s: string) => parseInline(s).map((x) => `${x.bold ? 'B' : ''}${x.underline ? 'U' : ''}:${x.text}`);

describe('글 상자의 부분 굵게·밑줄', () => {
  it('굵게와 밑줄을 따로, 겹쳐서 읽는다', () => {
    expect(show('가 __나__ 다')).toEqual([':가 ', 'U:나', ': 다']);
    expect(show('**가**나')).toEqual(['B:가', ':나']);
    for (const s of ['**__가__**', '__**가**__']) expect(show(s)).toEqual(['BU:가']);
    expect(show('__가 **나** 다__')).toEqual(['U:가 ', 'BU:나', 'U: 다']);
    expect(show('__가__나__다__')).toEqual(['U:가', ':나', 'U:다']);
  });
  it('빈칸으로 쓴 밑줄 문자와 닫히지 않은 표시는 그대로 둔다', () => {
    for (const s of ['이름: ____ 부서: ____', '이름__ 부서__', '__', '__가', '가**', '________', '___가___', 'a_b_c']) expect(show(s)).toEqual([`:${s}`]);
  });
  it('표시를 뺀 글자, 줄을 넘는 표시는 붙이지 않는다', () => {
    expect(stripInline('**가** __나__\n다')).toBe('가 나\n다');
    expect(stripInline('__가\n나__')).toBe('__가\n나__');
  });
  it('줄이 바뀌어도 밑줄이 이어지고, 상자 전체 밑줄도 된다', () => {
    const o: TextObject = { id: 'a', type: 'text', x: 0, y: 0, w: 26, h: 0, fontSize: 10, color: '#000', text: '가__나다라__' };
    const m = (s: string) => s.length * 10;
    expect(layoutStyledLines(o, m).lines.map((l) => l.map((x) => (x.underline ? 'U' : '') + x.text))).toEqual([['가', 'U나'], ['U다라']]);
    expect(layoutStyledLines({ ...o, text: '가', underline: true }, m).lines[0][0].underline).toBe(true);
  });
  it('붙였다 떼면 원래 글과 선택으로 돌아온다', () => {
    const run = (v: string, sel: string, ...marks: InlineMark[]) => {
      let r = { value: v, start: v.indexOf(sel), end: v.indexOf(sel) + sel.length };
      for (const m of marks) r = toggleInline(r.value, r.start, r.end, m)!;
      return [r.value, r.value.slice(r.start, r.end)];
    };
    expect(run('가 나 다', '나', '__')).toEqual(['가 __나__ 다', '나']);
    expect(run('가 나 다', ' 나 ', '__')).toEqual(['가 __나__ 다', '나']);
    for (const seq of [['__', '__'], ['**', '__', '**', '__'], ['__', '**', '__', '**'], ['**', '__', '__', '**']] as InlineMark[][]) expect(run('가 나 다', '나', ...seq)).toEqual(['가 나 다', '나']);
    expect(show(run('가나다', '나', '**', '__')[0])).toEqual([':가', 'BU:나', ':다']);
    expect(run('가 __나__ 다', '__나__', '__')[0]).toBe('가 나 다');
    expect(run('가 __나__ 다', '가 __나__ 다', '__')[0]).toBe('__가 나 다__');
  });
  it('여러 줄은 줄마다', () => {
    const on = toggleInline('가\n\n나', 0, 4, '__')!;
    expect(on.value).toBe('__가__\n\n__나__');
    expect(toggleInline(on.value, on.start, on.end, '__')!.value).toBe('가\n\n나');
    expect(toggleInline('  ', 0, 2, '__')).toBeUndefined();
  });
});
