// The note behind the About button.

const note = document.getElementById('note');

document.getElementById('about').addEventListener('click', () => note.showModal());
// The page around the note counts as the note itself, and what it says lies inside a div.
note.addEventListener('click', (e) => { if (e.target === note || e.target.closest('button')) note.close(); });
