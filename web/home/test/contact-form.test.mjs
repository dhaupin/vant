/**
 * web/home/test/contact-form.test.mjs
 * ===================================
 * The /contact composer's human check must survive re-renders: the visitor
 * reads "what is a + b?", types the answer (every keystroke is a state
 * update, so a re-render), and submits. The pair is drawn ONCE per mount.
 * Regression: a and b were drawn with Math.random() in the render body, so
 * typing the answer re-drew the question and the submit compared against
 * the NEW pair - a correct answer was refused ("The human check sum is
 * off") unless two random draws happened to share a sum.
 *
 * The package has no DOM test environment, so the island is driven through
 * a minimal useState harness (React's own element tree, our hook slots):
 * one call = one render of the same mounted instance.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const hooks = vi.hoisted(() => {
    const h = { slots: [], cursor: 0 }
    h.useState = (init) => {
        const i = h.cursor++
        if (!(i in h.slots)) h.slots[i] = typeof init === 'function' ? init() : init
        const set = (v) => { h.slots[i] = typeof v === 'function' ? v(h.slots[i]) : v }
        return [h.slots[i], set]
    }
    return h
})

vi.mock('react', async (importOriginal) => {
    const real = await importOriginal()
    return { ...real, default: { ...real.default, useState: hooks.useState }, useState: hooks.useState }
})

const { default: ContactForm } = await import('../src/islands/ContactForm.jsx')

function render() {
    hooks.cursor = 0
    return ContactForm()
}

function find(node, pred) {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) {
        for (const n of node) {
            const hit = find(n, pred)
            if (hit) return hit
        }
        return null
    }
    if (node.props && pred(node)) return node
    return node.props ? find(node.props.children, pred) : null
}

const question = (tree) => {
    const label = find(tree, (n) => n.props.htmlFor === 'cf-sum')
    const nums = [].concat(label.props.children).filter((c) => typeof c === 'number')
    return nums
}

afterEach(() => {
    hooks.slots = []
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('ContactForm human check', () => {
    it('keeps the same question across re-renders and accepts its correct answer', () => {
        const open = vi.fn()
        vi.stubGlobal('window', { open })
        // first mount draws 2 + 2; any later draw would be 8 + 8
        vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(0.99)

        const first = render()
        const [a, b] = question(first)
        expect([a, b]).toEqual([2, 2])

        // the visitor types a message and the answer to the question they SAW
        find(first, (n) => n.props.id === 'cf-message').props.onChange({ target: { value: 'hello' } })
        find(first, (n) => n.props.id === 'cf-sum').props.onChange({ target: { value: String(a + b) } })

        const second = render() // the keystrokes re-render the island
        expect(question(second)).toEqual([a, b])

        find(second, (n) => n.type === 'form').props.onSubmit({ preventDefault() {} })
        const third = render()
        expect(find(third, (n) => n.props.className === 'form-error')).toBeNull()
        expect(open).toHaveBeenCalledTimes(1)
        expect(String(open.mock.calls[0][0])).toContain('https://github.com/dhaupin/vant/issues/new?')
    })

    it('still refuses a wrong sum', () => {
        const open = vi.fn()
        vi.stubGlobal('window', { open })
        vi.spyOn(Math, 'random').mockReturnValue(0)
        const first = render()
        find(first, (n) => n.props.id === 'cf-message').props.onChange({ target: { value: 'hello' } })
        find(first, (n) => n.props.id === 'cf-sum').props.onChange({ target: { value: '5' } })
        find(render(), (n) => n.type === 'form').props.onSubmit({ preventDefault() {} })
        expect(find(render(), (n) => n.props.className === 'form-error')).not.toBeNull()
        expect(open).not.toHaveBeenCalled()
    })
})
