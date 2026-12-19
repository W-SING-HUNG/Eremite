document.getElementById('feedback').addEventListener('submit', event => {
  event.preventDefault();
  const details = new FormData(event.currentTarget).get('details').trim();
  if (!details) return;
  const url = URL.createObjectURL(new Blob(['Eremite\n\n' + details + '\n'], { type: 'text/plain;charset=utf-8' }));
  Object.assign(document.createElement('a'), { href: url, download: 'Eremite-feedback.txt' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
