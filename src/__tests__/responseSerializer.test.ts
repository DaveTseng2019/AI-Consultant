import { describe, expect, it } from 'vitest';
import { finalResponseText, serializeResponseText } from '../../injected/responseSerializer';

interface FakeNode {
  nodeType: number;
  tagName?: string;
  childNodes?: FakeNode[];
  attributes?: Record<string, string>;
  readonly textContent: string;
  getAttribute?: (name: string) => string | null;
}

function text(content: string): FakeNode {
  return { nodeType: 3, textContent: content };
}

function element(tag: string, children: FakeNode[] = [], attributes: Record<string, string> = {}): FakeNode {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    childNodes: children,
    attributes,
    get textContent() {
      return children.map((child) => child.textContent).join('');
    },
    getAttribute(name) {
      return attributes[name] ?? null;
    },
  };
}

const serialize = (node: FakeNode) => serializeResponseText(node as unknown as Element);

describe('serializeResponseText', () => {
  it('keeps block boundaries and converts semantic inline markup', () => {
    const root = element('div', [
      element('h2', [text('Result')]),
      element('p', [text('First '), element('strong', [text('important')]), text(' line.')]),
      element('p', [text('Second'), element('br'), text('line with '), element('em', [text('emphasis')])]),
      element('a', [text('Source')], { href: 'https://example.com/docs' }),
    ]);

    expect(serialize(root)).toBe(
      '## Result\n\nFirst **important** line.\n\nSecond\nline with *emphasis*\n\n[Source](https://example.com/docs)',
    );
  });

  it('drops aria-hidden prose but keeps it in inline code and link labels', () => {
    const span = (value: string) => element('span', [text(value)], { 'aria-hidden': 'true' });
    const root = element('p', [
      span('decoration'), text('See '), element('code', [span('x')]), text(' in '),
      element('a', [span('Docs')], { href: 'https://example.org/' }),
    ]);

    expect(serialize(root)).toBe('See `x` in [Docs](https://example.org/)');
  });

  it('keeps ordered, unordered, and nested list structure', () => {
    const root = element('ul', [
      element('li', [text('one')]),
      element('li', [text('two'), element('ol', [element('li', [text('nested')])])]),
    ]);

    expect(serialize(root)).toBe('- one\n- two\n  1. nested');
  });

  it('preserves list starts and the order of prose around nested lists, skipping hidden entries', () => {
    const root = element('ol', [
      element('li', [text('preview')], { 'aria-hidden': 'true' }),
      element('li', [
        text('intro'),
        element('ul', [element('li', [text('nested')])]),
        element('ol', [element('li', [text('preview')])], { 'aria-hidden': 'true' }),
        text('conclusion'),
      ]),
      element('li', [text('next')]),
    ], { start: '9' });
    expect(serialize(root)).toBe('9. intro\n   - nested\n\n   conclusion\n10. next');
  });

  it('keeps the entire code fence in its blockquote and list', () => {
    const code = element('pre', [element('code', [text('one\n  two')])]);
    const list = element('ul', [element('li', [code])]);
    const fence = '```';
    expect(serialize(element('blockquote', [list]))).toBe(
      '> - ' + fence + '\n>   one\n>     two\n>   ' + fence,
    );
  });

  it('excludes hidden rows and sections without discarding visible table cells', () => {
    const row = element('tr', [element('td', [text('preview')])], { 'aria-hidden': 'true' });
    const table = element('table', [
      element('tbody', [element('tr', [element('td', [text('hidden')])])], { 'aria-hidden': 'true' }),
      element('tr', [element('th', [text('title')])]), row,
      element('tr', [element('td', [text('value')])]),
    ]);
    expect(serialize(table)).toBe('| title |\n| --- |\n| value |');
  });

  it('converts only direct table rows and cells, escaping pipes without duplicating nested rows', () => {
    const nested = element('table', [element('tbody', [element('tr', [element('td', [text('inner|value')])])])]);
    const root = element('table', [
      element('thead', [element('tr', [element('th', [text('Name')]), element('th', [text('Value')])])]),
      element('tbody', [element('tr', [element('td', [text('outer')]), element('td', [text('cell '), nested])])]),
    ]);

    const serialized = serialize(root);
    expect(serialized).toBe('| Name | Value |\n| --- | --- |\n| outer | cell inner\\|value |');
    expect(serialized.split('\n')).toHaveLength(3);
  });

  it('keeps aria-hidden cells under their headers and reads math inside aria-hidden wrappers', () => {
    const formula = element('math', [element('annotation', [text('x^2')], { encoding: 'application/x-tex' })]);
    const root = element('table', [
      element('tr', [element('th', [text('Name')]), element('th', [text('Value')])]),
      element('tr', [element('td', [text('A')], { 'aria-hidden': 'true' }), element('td', [text('B')])]),
      element('tr', [
        element('th', [text('C')], { 'aria-hidden': 'true' }),
        element('td', [element('span', [formula], { 'aria-hidden': 'true' })]),
      ]),
    ]);

    expect(serialize(root)).toBe('| Name | Value |\n| --- | --- |\n| A | B |\n| C | $x^2$ |');
  });

  it('skips hidden table rows, cells and inline previews without losing math', () => {
    const root = element('table', [
      element('tr', [element('td', [text('old row')])], { hidden: '' }),
      element('tr', [
        element('td', [text('old cell')], { hidden: '' }),
        element('td', [
          text('42'), element('span', [text('41')], { hidden: 'hidden' }),
          element('span', [text('40')], { hidden: '' }),
        ]),
        element('td', [element('span', [
          element('span', [text('x²')], { 'aria-hidden': 'true' }),
        ], { class: 'katex', 'aria-hidden': 'true' })]),
      ]),
    ]);
    expect(serializeResponseText(root as unknown as Element, '.hidden')).toBe('| 42 | x² |\n| --- | --- |');
  });

  it('converts tables whose rows are direct children of <table>', () => {
    const root = element('table', [
      element('tr', [element('th', [text('Name')]), element('th', [text('Value')])]),
      element('tr', [element('td', [text('a')]), element('td', [text('b')])]),
    ]);

    expect(serialize(root)).toBe('| Name | Value |\n| --- | --- |\n| a | b |');
  });

  it('uses fenced code while preserving indentation on the very first preformatted line', () => {
    const root = element('pre', [
      element('code', [text('    firstLine()\n  secondLine()')], { class: 'language-ts' }),
    ]);

    expect(serialize(root)).toBe('```ts\n    firstLine()\n  secondLine()\n```');
  });

  it('keeps a code block whose only text is in aria-hidden highlighter spans', () => {
    const code = Object.assign(element('code', [
      element('span', [text('if (ok)')], { 'aria-hidden': 'true' }),
      element('span', [text('  return 42')], { 'aria-hidden': 'true' }),
    ]), { innerText: 'if (ok)\n  return 42' });

    expect(serialize(element('pre', [code]))).toBe('```\nif (ok)\n  return 42\n```');
  });

  it.each([undefined, '[role="status"]'])('keeps hidden copies out of literal text with omissions %s', (selector) => {
    const preview = element('span', [text('old')], { hidden: '' });
    const duplicate = element('span', [text('duplicate')], { hidden: 'hidden' });
    const code = element('code', [text('  return '), preview, text('42'), duplicate]);
    const root = element('div', [
      element('p', [element('code', [preview, text('inline'), duplicate])]),
      element('pre', [element('code', [text('wrong')], { hidden: '' }), code]),
      element('pre', [Object.assign(element('code', [text('visible'), duplicate]), { innerText: 'visible\nduplicate' })]),
      element('p', [element('a', [text('Source'), duplicate, preview], { href: 'https://example.org/' })]),
      element('p', [text('hidden prose')], { hidden: '' }),
    ]);
    expect(serializeResponseText(root as unknown as Element, selector)).toBe([
      '`inline`', '```\n  return 42\n```', '```\nvisible\n```', '[Source](https://example.org/)',
    ].join('\n\n'));
  });

  it('fences bare <pre> blocks that have no inner <code>', () => {
    const root = element('pre', [text('if x:\n    y()')]);

    expect(serialize(root)).toBe('```\nif x:\n    y()\n```');
  });

  it('labels an unlabelled Mermaid block so it still renders as a diagram', () => {
    // Gemini names no language anywhere in the block, so the fence came out bare and every diagram
    // in an export rendered as plain code. The opening keyword is the only evidence left.
    const root = element('pre', [element('code', [text('flowchart TD\n    A --> B')], { class: 'code-container' })]);

    expect(serialize(root)).toBe('```mermaid\nflowchart TD\n    A --> B\n```');
  });

  it('leaves a non-Mermaid unlabelled block as a bare fence', () => {
    const root = element('pre', [element('code', [text('SELECT 1')], { class: 'code-container' })]);

    expect(serialize(root)).toBe('```\nSELECT 1\n```');
  });

  it('recovers a diagram drawn straight into the answer with no code block around it', () => {
    // Grok emits a container div holding only the rendered SVG, which is dropped as a graphic, so
    // the diagram left no trace at all in the export -- not even an empty fence.
    const container = Object.assign(element('div', [element('svg')], { class: 'mermaid flex' }), {
      __reactFiber$abc: { return: { memoizedProps: { content: 'graph TD\n    A --> B\n' } } },
    });

    expect(serialize(element('div', [element('p', [text('here:')]), container]))).toBe(
      'here:\n\n```mermaid\ngraph TD\n    A --> B\n```',
    );
  });

  it('reads the source from a diagram block that never rendered, and digs it out of one that did', () => {
    // Claude marks both with the same attribute: the <pre> kept its source because the diagram
    // failed to render, while the rendered one moved its SVG into a shadow root.
    const failed = element('pre', [text('sankey-beta\n\nA,B,1')], { 'data-mermaid': 'true' });
    const rendered = Object.assign(element('div', [], { 'data-mermaid': 'true', role: 'img' }), {
      __reactFiber$abc: { return: { memoizedProps: { source: 'graph TD\n    A --> B\n' } } },
    });

    expect(serialize(element('div', [failed, rendered]))).toBe(
      '```mermaid\nsankey-beta\n\nA,B,1\n```\n\n```mermaid\ngraph TD\n    A --> B\n```',
    );
  });

  it('drops a rendered diagram whose container hides no readable source', () => {
    const container = element('div', [element('svg')], { class: 'mermaid' });

    expect(serialize(element('div', [element('p', [text('only text')]), container]))).toBe('only text');
  });

  it('recovers the source of a diagram the provider rendered as a picture', () => {
    // ChatGPT replaces a mermaid block with an image and a menu button, so the only text left in
    // the <pre> is the button's label. Exporting that label as the code block loses every diagram.
    const pane = Object.assign(
      element('div', [element('button', [text('Diagram options')])], { 'data-code-block-preview-pane': 'mermaid' }),
      { __reactProps$abc: { children: [{ props: { children: { props: { source: 'flowchart LR\n    A --> B\n' } } } }] } },
    );

    expect(serialize(element('pre', [pane]))).toBe('```mermaid\nflowchart LR\n    A --> B\n```');
  });

  it('drops a rendered diagram whose source cannot be read instead of exporting the button label', () => {
    const pane = element('div', [element('button', [text('Diagram options')])], {
      'data-code-block-preview-pane': 'mermaid',
    });

    expect(serialize(element('div', [element('p', [text('before')]), element('pre', [pane])]))).toBe('before');
  });

  it('recovers code-block line breaks from the rendered layout when the markup has none', () => {
    // A highlighter that wraps every line in its own element leaves no newline character in the
    // markup. textContent then joins the lines into one run-on string that still carries their
    // indentation, which flattens an ASCII diagram into a single unreadable line in the export.
    const lines = ['PostgreSQL', '├── users', '└── memories'];
    const code = Object.assign(
      element('code', lines.map((line) => element('span', [text(line)]))),
      { innerText: lines.join('\n') },
    );

    expect(serialize(element('pre', [code]))).toBe('```\nPostgreSQL\n├── users\n└── memories\n```');
  });

  it('ignores incidental outer whitespace when checking line-wrapped code markup', () => {
    const lines = ['PostgreSQL', '├── users', '└── memories'];
    const code = Object.assign(
      element('code', [
        text('\n  '),
        ...lines.map((line) => element('span', [text(line)])),
        text('  \n'),
      ]),
      { innerText: lines.join('\n') },
    );

    expect(serialize(element('pre', [code]))).toBe('```\nPostgreSQL\n├── users\n└── memories\n```');
  });

  it('uses the rendered line breaks when one-line markup only ends in a newline', () => {
    const code = Object.assign(element('code', [text('first() second()\n')]), {
      innerText: 'first()\nsecond()',
    });

    expect(serialize(element('pre', [code]))).toBe('```\nfirst()\nsecond()\n```');
  });

  it('keeps the literal markup when the code block already carries its own newlines', () => {
    // innerText reports what the layout shows, which can drop leading indentation. Markup that
    // already has the line breaks is the more faithful source, so it wins.
    const code = Object.assign(element('code', [text('first()\n    second()')]), {
      innerText: 'first()\nsecond()',
    });

    expect(serialize(element('pre', [code]))).toBe('```\nfirst()\n    second()\n```');
  });

  it('restores code blocks verbatim when they contain String.replace substitution patterns', () => {
    // $&, $' and $` are special inside a replacement string and rewrite the block with the
    // placeholder or the surrounding text. The result still looks like valid code, and it is
    // forwarded verbatim to the next AI in the workflow.
    const code = 'echo "$&" && echo \'$`\' && echo "$\'" && echo "100$$"';
    const root = element('div', [
      element('p', [text('Run this:')]),
      element('pre', [element('code', [text(code)])]),
    ]);

    expect(serialize(root)).toBe(`Run this:\n\n\`\`\`\n${code}\n\`\`\``);
  });

  it('drops the screen-reader-only copy of a tool pill label', () => {
    const root = element('div', [
      element('div', [
        element('button', [text('Searched the web')], { 'data-testid': 'tool-status-pill' }),
        element('span', [text('Searched the web')], { class: 'sr-only' }),
      ]),
      element('p', [text('The answer itself.')]),
    ]);

    expect(serialize(root)).toBe('The answer itself.');
  });

  it('keeps rendered math instead of dropping the aria-hidden formula', () => {
    const katex = (tex: string, glyphs: string) =>
      element('span', [
        element('span', [
          element('math', [
            element('semantics', [
              element('mrow', [text(glyphs)]),
              element('annotation', [text(tex)], { encoding: 'application/x-tex' }),
            ]),
          ]),
        ], { class: 'katex-mathml' }),
        element('span', [text(glyphs)], { class: 'katex-html', 'aria-hidden': 'true' }),
      ], { class: 'katex', 'aria-hidden': 'true' });

    const root = element('p', [
      text('約 '),
      katex('\\$0.003', '$0.003'),
      text(' / 分鐘'),
    ]);
    const noSource = element('p', [
      text('約 '),
      element('span', [element('span', [text('$0.18')], { class: 'katex-html', 'aria-hidden': 'true' })], { class: 'katex' }),
      text(' / 小時'),
    ]);

    expect(serialize(root)).toBe('約 $\\$0.003$ / 分鐘');
    expect(serialize(noSource)).toBe('約 $0.18 / 小時');
  });

  it('keeps numerator before denominator when a fraction ships only its KaTeX glyphs', () => {
    // Shape captured from ChatGPT: no katex-mathml, and the vlist lists the denominator first.
    const span = (children: FakeNode[], className = '') => element('span', children, className ? { class: className } : {});
    const row = (content: FakeNode[]) => span([span([], 'pstrut'), ...content]);
    const fraction = (numerator: FakeNode[], denominator: FakeNode[]) =>
      span([
        span([], 'mopen nulldelimiter'),
        span([
          span([
            span([row(denominator), row([span([], 'frac-line')]), row(numerator)], 'vlist'),
            span([text('​')], 'vlist-s'),
          ], 'vlist-r'),
        ], 'mfrac'),
        span([], 'mclose nulldelimiter'),
      ], 'mord');
    const glyphs = (content: FakeNode[]) =>
      element('span', [span([span([], 'strut'), ...content], 'base')], { class: 'katex-html', 'aria-hidden': 'true' });
    const displayMath = (content: FakeNode[]) =>
      element('span', [span([glyphs(content)], 'katex')], { class: 'katex-display' });

    const boxed = element('div', [
      element('p', [text('可以寫成：')]),
      displayMath([
        span([
          span([
            span([text('實際價值')], 'mord cjk_fallback'),
            span([text('=')], 'mrel'),
            fraction(
              [span([text('任務完成品質')], 'mord'), span([text('×')], 'mbin'), span([text('速度')], 'mord')],
              [span([text('成本')], 'mord')],
            ),
          ], 'boxpad'),
        ], 'mord'),
      ]),
      element('p', [text('例如：')]),
    ]);
    const numeric = displayMath([
      span([text('實際價值')], 'mord'),
      span([text('=')], 'mrel'),
      fraction([span([text('90')], 'mord'), span([text('×')], 'mbin'), span([text('80')], 'mord')], [span([text('40')], 'mord')]),
      span([text('=')], 'mrel'),
      span([text('180')], 'mord'),
    ]);

    expect(serialize(boxed)).toBe('可以寫成：\n\n實際價值 = (任務完成品質 × 速度) / 成本\n\n例如：');
    expect(serialize(numeric)).toBe('實際價值 = (90 × 80) / 40 = 180');
  });

  it('serializes native block MathML as display TeX', () => {
    const formula = element('math', [
      element('semantics', [
        element('mrow', [text('x²')]),
        element('annotation', [text('x^2')], { encoding: 'application/x-tex' }),
      ]),
    ], { display: 'block' });
    const root = element('div', [text('Before'), formula, text('After')]);

    expect(serialize(root)).toBe('Before\n\n$$x^2$$\n\nAfter');
  });

  it('ignores non-elements safely and falls back when childNodes is unavailable', () => {
    const root = element('div', [
      { nodeType: 8, textContent: 'hidden comment' },
      element('span', [text('decorative')], { 'aria-hidden': 'true' }),
      element('span', [text('visible')]),
      element('button', [text('Copy')]),
    ]);
    const bare = { nodeType: 1, tagName: 'DIV', textContent: ' native answer ' };

    expect(serialize(root)).toBe('visible');
    expect(serializeResponseText(bare as unknown as Element)).toBe('native answer');
  });
});

describe('ChatGPT code widget', () => {
  const code = "if True:\n    print('a  b')";
  const widget = (source: string) => {
    const line = (...children: FakeNode[]) => element('div', children);
    const header = element('div', [
      element('svg'),
      element('div', [text('Python')]),
      element('div', [element('button', [], { 'aria-label': '複製代碼' }), element('button', [text('執行')])]),
    ], { 'data-markdown-copy': 'exclude', contenteditable: 'false' });
    const editor = element('div', [
      line(element('span', [text('if')]), text(' '), element('span', [text('True')]), text(':')),
      line(text('    '), element('span', [text('print')]), text('('), element('span', [text("'a  b'")]), text(')')),
    ], { contenteditable: 'true', role: 'textbox', 'data-language': 'python' });
    const frame = element('div', [header, element('div', [editor])], {
      'data-code-block': 'true', 'data-markdown-copy': 'code-block', 'data-language': 'python',
    });
    return element('div', [
      element('div', [frame], { 'data-language': 'python', 'data-chatgpt-copy-code': source }),
    ], { 'data-client-defined-widget': 'code_block' });
  };

  it('fences the exact copy source and leaves out the widget chrome', () => {
    expect(serialize(element('div', [widget(code + '\n')]))).toBe('```python\n' + code + '\n```');
    expect(serialize(element('div', [widget(code.replace('\n', '\r\n'))]))).toBe('```python\n' + code + '\n```');
  });

  it('lengthens the fence when the copy source holds a fence', () => {
    expect(serialize(element('div', [widget('a = """\n```\n"""')]))).toBe('````python\na = """\n```\n"""\n````');
  });

  it('indents a widget in a list item the same way as a <pre> block', () => {
    const inList = (block: FakeNode) =>
      serialize(element('ol', [element('li', [element('p', [text('run')]), block])], { start: '3' }));
    const pre = element('pre', [element('code', [text(code)], { class: 'language-python' })]);

    expect(inList(widget(code))).toBe(inList(pre));
    expect(inList(widget(code))).toBe("3. run\n\n   ```python\n   if True:\n       print('a  b')\n   ```");
  });

  it('reads the children as before when the copy source is empty', () => {
    const output = serialize(element('div', [widget('')]));

    expect(output).not.toContain('```');
    expect(output).toContain("print('a b')");
  });
});

describe('finalResponseText', () => {
  it('uses the finish-time DOM read as authoritative and falls back only when it is absent', () => {
    expect(finalResponseText('opening line', 'opening line and the rest')).toBe('opening line and the rest');
    expect(finalResponseText('a longer streamed draft', 'short final answer')).toBe('short final answer');
    expect(finalResponseText('same length A', 'same length B')).toBe('same length B');
    expect(finalResponseText('the cached answer', null)).toBe('the cached answer');
  });
});
