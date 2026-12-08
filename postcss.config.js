// SPDX-License-Identifier: MIT
import purgeCSSPlugin from '@fullhuman/postcss-purgecss';
import purgecssConfig from './purgecss.config.js';
import cssnano from 'cssnano';

export default {
  plugins: [
    // Only purge in production
    ...(process.env.NODE_ENV === 'production' ? [purgeCSSPlugin(purgecssConfig)] : []),
    // Minify after purging
    // cssnano 10 runs its default preset when no options are given; preset strings throw.
    ...(process.env.NODE_ENV === 'production' ? [cssnano()] : []),
  ],
};
