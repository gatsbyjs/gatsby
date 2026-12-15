
const babylon = require(`@babel/parser`)
const traverse = require(`@babel/traverse`).default

const fileExtsToProcess = new Set([`js`, `jsx`, `ts`, `tsx`])

function shouldOnCreateNode({ node }) {
  return fileExtsToProcess.has(node.extension)
}

/**
 * Returns a supported, statically known object property key.
 */
function getPropertyKey(property) {
  if (!property || property.type !== `ObjectProperty`) {
    return null
  }

  if (property.computed) {
    return null
  }

  const { key } = property

  if (key.type === `Identifier`) {
    return key.name
  }

  if (
    key.type === `StringLiteral` ||
    key.type === `NumericLiteral`
  ) {
    return String(key.value)
  }

  return null
}

/**
 * Converts supported static Babel AST expressions
 * into ordinary JavaScript values.
 *
 * Unsupported dynamic expressions return undefined.
 */
function parseData(node) {
  if (!node) {
    return undefined
  }

  switch (node.type) {
    case `StringLiteral`:
    case `NumericLiteral`:
    case `BooleanLiteral`:
      return node.value

    case `NullLiteral`:
      return null

    case `TemplateLiteral`:
      // Only resolve template literals without expressions.
      if (node.expressions.length !== 0) {
        return undefined
      }

      return node.quasis
        .map(quasi => quasi.value.cooked ?? quasi.value.raw)
        .join(``)

    case `ObjectExpression`: {
      const value = {}

      for (const property of node.properties) {
        if (property.type === `SpreadElement`) {
          continue
        }

        const key = getPropertyKey(property)

        if (key === null) {
          continue
        }

        const propertyValue = parseData(property.value)

        if (propertyValue !== undefined) {
          Object.defineProperty(value, key, {
            value: propertyValue,
            enumerable: true,
            configurable: true,
            writable: true,
          })
        }
      }

      return value
    }

    case `ArrayExpression`:
      return node.elements.map(element =>
        element === null ? null : parseData(element)
      )

    case `UnaryExpression`:
      if (
        node.operator === `-` &&
        node.argument.type === `NumericLiteral`
      ) {
        return -node.argument.value
      }

      if (
        node.operator === `+` &&
        node.argument.type === `NumericLiteral`
      ) {
        return node.argument.value
      }

      return undefined

    default:
      return undefined
  }
}

/**
 * Checks whether an assignment targets a frontmatter property.
 */
function isFrontmatterAssignment(node) {
  if (
    node.left.type !== `MemberExpression` ||
    node.left.optional
  ) {
    return false
  }

  const { property, computed } = node.left

  if (!computed) {
    return (
      property.type === `Identifier` &&
      property.name === `frontmatter`
    )
  }

  return (
    property.type === `StringLiteral` &&
    property.value === `frontmatter`
  )
}

/**
 * Extracts statically declared frontmatter from a Babel AST.
 */
function extractFrontmatter(ast) {
  const frontmatter = {}

  function addProperties(objectExpression) {
    if (!objectExpression || objectExpression.type !== `ObjectExpression`) {
      return
    }

    for (const property of objectExpression.properties) {
      if (property.type !== `ObjectProperty`) {
        continue
      }

      const key = getPropertyKey(property)

      if (key === null) {
        continue
      }

      const value = parseData(property.value)

      if (value !== undefined) {
        Object.defineProperty(frontmatter, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
    }
  }

  traverse(ast, {
    AssignmentExpression(path) {
      const { node } = path

      if (isFrontmatterAssignment(node)) {
        addProperties(node.right)
      }
    },

    ExportNamedDeclaration(path) {
      const { declaration } = path.node

      if (!declaration || declaration.type !== `VariableDeclaration`) {
        return
      }

      for (const declarator of declaration.declarations) {
        if (
          declarator.id.type === `Identifier` &&
          declarator.id.name === `frontmatter` &&
          declarator.init
        ) {
          addProperties(declarator.init)
        }
      }
    },
  })

  return frontmatter
}

async function onCreateNode({
  node,
  actions,
  loadNodeContent,
  createContentDigest,
}) {
  const { createNode, createParentChildLink } = actions

  if (!shouldOnCreateNode({ node })) {
    return
  }

  const code = await loadNodeContent(node)

  const options = {
    sourceType: `module`,
    allowImportExportEverywhere: true,
    plugins: [
      `jsx`,
      `doExpressions`,
      `objectRestSpread`,
      [
        `decorators`,
        {
          decoratorsBeforeExport: true,
        },
      ],
      `classProperties`,
      `exportExtensions`,
      `asyncGenerators`,
      `functionBind`,
      `functionSent`,
      `dynamicImport`,
      fileExtsToProcess.has(node.extension) &&
      (node.extension === `ts` || node.extension === `tsx`)
        ? `typescript`
        : `flow`,
    ],
  }

  let frontmatter = {}
  let error = false

  try {
    const ast = babylon.parse(code, options)
    frontmatter = extractFrontmatter(ast)
  } catch (e) {
    error = {
      err: true,
      code: e.code,
      message: e.message,
      stack: e.stack,
    }
  }

  // Preserve the original behaviour of only creating
  // a Gatsby node when frontmatter contains data.
  if (Object.keys(frontmatter).length === 0) {
    return
  }

  const exportsData = {
    ...frontmatter,
    error,
  }

  const contentDigest = createContentDigest(node)

  const nodeData = {
    id: `${node.id} >>> JavascriptFrontmatter`,
    children: [],
    parent: node.id,
    node: { ...node },
    internal: {
      contentDigest,
      type: `JavascriptFrontmatter`,
    },
    frontmatter: exportsData,
  }

  if (node.internal.type === `File`) {
    nodeData.fileAbsolutePath = node.absolutePath
  }

  createNode(nodeData)
  createParentChildLink({
    parent: node,
    child: nodeData,
  })
}

exports.shouldOnCreateNode = shouldOnCreateNode
exports.onCreateNode = onCreateNode
