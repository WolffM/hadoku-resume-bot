/** Which tag family a block tag belongs to, for its chip colour. */
export function facetOf(tag: string): 'tech' | 'layer' | 'story' | 'plain' {
  if (tag.startsWith('tech:')) return 'tech'
  if (tag.startsWith('layer:')) return 'layer'
  if (tag.startsWith('story:')) return 'story'
  return 'plain'
}
