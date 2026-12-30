/**
 * @jest-environment jsdom
 */

import React from "react"
import { render } from "@testing-library/react"
import { Script } from "../gatsby-script"

describe(`Script`, () => {
  it(`calls only the remounted onLoad if unmounted before the script loaded`, () => {
    const src = `https://example.com/script.js`
    const staleOnLoad = jest.fn()
    const onLoad = jest.fn()

    const { unmount } = render(<Script src={src} onLoad={staleOnLoad} />)
    const script = document.querySelector(`script`)
    unmount()
    render(<Script src={src} onLoad={onLoad} />)
    script.dispatchEvent(new Event(`load`))

    expect(onLoad).toHaveBeenCalledTimes(1)
    expect(staleOnLoad).not.toHaveBeenCalled()
  })
})
