export default {
  plugins: {
    tailwindcss: {
      content: ['./index.html', './src/map.js', './src/dashboard.js'],
      theme: { extend: { fontFamily: { sans: ['Inter Variable', 'system-ui', 'sans-serif'] } } },
    },
    autoprefixer: {},
  },
};
