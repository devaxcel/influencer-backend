// Lamba text ko hadd ke andar lana: faalto khali jagah hata kar, lafz ke kinare pe kaat kar "…" lagana
// (Person.headline 160, name 120, bio 3000 se zyada ho to save hi nahi hota tha)
export function fitText(text: string | undefined | null, max: number): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const cut = clean.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  const base = space > max * 0.6 ? cut.slice(0, space) : cut
  return `${base.replace(/[\s,.;:!-]+$/, '')}…`
}
