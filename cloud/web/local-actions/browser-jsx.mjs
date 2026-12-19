import { createElement, Fragment } from 'react';
export { Fragment };
export function jsx(type, props, key) { return createElement(type, key === undefined ? props : { ...props, key }); }
export const jsxs = jsx;
