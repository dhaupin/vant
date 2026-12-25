/**
 * test/term-copy.test.mjs (vant-home)
 * ===================================
 * The copy button must include text inside JSX spans, not only top-level
 * strings. Otherwise it copies broken commands such as " init" without
 * "vant". Prompts ("$ ") are stripped from each copied line.
 */

import { describe, expect, it } from 'vitest'
import React from 'react'
import { termText } from '../src/components/Term.jsx'

describe('Term copy text', () => {
    it('keeps text inside prompt and command spans and strips line prompts', () => {
        const children = [
            React.createElement('span', { key: 'p1', className: 'prompt' }, '$ '),
            'npm install -g vant-os\n',
            React.createElement('span', { key: 'p2', className: 'prompt' }, '$ '),
            React.createElement('span', { key: 'c2', className: 'cmd' }, 'vant'),
            ' init\n',
            '  -v mounts:/app/models\n',
        ]
        expect(termText(children)).toBe('npm install -g vant-os\nvant init\n  -v mounts:/app/models\n')
    })

    it('keeps nested comment spans', () => {
        const children = [
            React.createElement('span', { key: 'p', className: 'prompt' }, '$ '),
            React.createElement('span', { key: 'c', className: 'cmd' }, 'vant'),
            ' mcp\n',
            React.createElement('span', { key: 'n', className: 'cmt' }, '# MCP server on 127.0.0.1:3457'),
        ]
        expect(termText(children)).toBe('vant mcp\n# MCP server on 127.0.0.1:3457')
    })
})
