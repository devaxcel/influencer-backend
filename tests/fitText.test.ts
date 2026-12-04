import { fitText } from '../src/utils/fitText'

describe('fitText', () => {
  it('leaves short text alone and tidies spaces', () => {
    expect(fitText('  Former   cricketer  ', 160)).toBe('Former cricketer')
    expect(fitText(undefined, 10)).toBe('')
  })

  it('cuts long text at a word and adds an ellipsis, never over the limit', () => {
    const long = 'Former Prime Minister of Pakistan, cricketer turned politician and founder of a political party and a cancer hospital in Lahore, who also captained the 1992 World Cup winning team of Pakistan'
    const out = fitText(long, 100)
    expect(out.length).toBeLessThanOrEqual(100)
    expect(out.startsWith('Former Prime Minister of Pakistan')).toBe(true)
    expect(out.endsWith('…')).toBe(true)
    expect(out).not.toMatch(/\s…$/)
  })

  it('handles one very long word', () => {
    expect(fitText('a'.repeat(300), 50).length).toBeLessThanOrEqual(50)
  })
});
