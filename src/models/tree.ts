export interface INode {
  id: string
  depth?: number
  expanded?: boolean
  subitems?: INode[]
}

interface TreeNode {
  subitems?: TreeNode[]
}

export function dfs<T extends TreeNode>(node: T, fn: (node: T) => void) {
  fn(node)
  node.subitems?.forEach((child) => dfs(child as T, fn))
}
