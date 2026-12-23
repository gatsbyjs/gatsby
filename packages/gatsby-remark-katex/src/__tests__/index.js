const Remark = require(`remark`)
const visit = require(`unist-util-visit`)

// No snapshots: they only record KaTeX's own markup, so these tests check how the plugin uses KaTeX instead
describe.each([
  [`0.16`, `katex`],
  [`0.18`, `katex-0.18`],
])(`remark katex plugin with katex %s`, (version, katexPackage) => {
  let plugin

  beforeAll(() => {
    jest.resetModules()
    jest.doMock(`katex`, () => jest.requireActual(katexPackage))
    plugin = require(`../index`)
  })

  afterAll(() => {
    jest.dontMock(`katex`)
  })

  // Runs the plugin on markdown and returns the HTML tree it attached to the math node
  const render = (markdown, nodeType, pluginOptions) => {
    let remark = new Remark()
    for (const parserPlugin of plugin.setParserPlugins()) {
      remark = remark.use(parserPlugin)
    }
    const markdownAST = remark.parse(markdown)
    plugin({ markdownAST }, pluginOptions)

    const mathNodes = []
    visit(markdownAST, nodeType, node => {
      mathNodes.push(node)
    })
    expect(mathNodes).toHaveLength(1)
    return { type: `root`, children: mathNodes[0].data.hChildren }
  }

  const findByClass = (tree, className) => {
    const found = []
    visit(tree, `element`, node => {
      if (node.properties.className?.includes(className)) {
        found.push(node)
      }
    })
    return found
  }

  const getText = tree => {
    let text = ``
    visit(tree, `text`, node => {
      text += node.value
    })
    return text
  }

  // KaTeX embeds the LaTeX source it rendered in a MathML annotation
  const getSource = tree => {
    const annotations = []
    visit(tree, { tagName: `annotation` }, node => {
      annotations.push(node)
    })
    expect(annotations).toHaveLength(1)
    return getText(annotations[0])
  }

  it(`uses the expected katex version`, () => {
    expect(require(`katex`).version.startsWith(`${version}.`)).toBe(true)
  })

  it.each([
    [`$`, `$a^2 + b^2 = c^2$`],
    [`$$`, `$$a^2 + b^2 = c^2$$`],
  ])(`renders math between inline %s in inline mode`, (_, markdown) => {
    const tree = render(markdown, `inlineMath`)

    expect(findByClass(tree, `katex`)).toHaveLength(1)
    expect(findByClass(tree, `katex-display`)).toHaveLength(0)
    expect(getSource(tree)).toBe(`a^2 + b^2 = c^2`)
  })

  it(`renders a $$ block in display mode`, () => {
    const tree = render(`$$\na^2 + b^2 = c^2\n$$`, `math`)

    expect(findByClass(tree, `katex-display`)).toHaveLength(1)
    expect(findByClass(tree, `katex`)).toHaveLength(1)
    expect(getSource(tree)).toBe(`a^2 + b^2 = c^2`)
  })

  it.each([
    [`inline`, `$\\custom$`, `inlineMath`],
    [`block`, `$$\n\\custom\n$$`, `math`],
  ])(`passes plugin options to katex for %s math`, (_, markdown, nodeType) => {
    const tree = render(markdown, nodeType, {
      macros: { "\\custom": `xyz` },
    })

    const [html] = findByClass(tree, `katex-html`)
    expect(getText(html)).toBe(`xyz`)
  })

  it(`throws on invalid LaTeX by default`, () => {
    expect(() => render(`$\\frac{a}$`, `inlineMath`)).toThrow(
      /KaTeX parse error/
    )
  })

  it(`renders invalid LaTeX as an error with throwOnError: false`, () => {
    const tree = render(`$\\frac{a}$`, `inlineMath`, { throwOnError: false })

    const [error] = findByClass(tree, `katex-error`)
    expect(getText(error)).toBe(`\\frac{a}`)
  })
})
