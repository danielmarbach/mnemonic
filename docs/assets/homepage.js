const menu = document.querySelector('.menu');
const navigation = document.getElementById('navigation');

function showMenu(open) {
  navigation.classList.toggle('open', open);
  menu.setAttribute('aria-expanded', String(open));
}

menu.addEventListener('click', () => {
  const opening = !navigation.classList.contains('open');
  showMenu(opening);
  if (opening) navigation.querySelector('a').focus();
});
navigation.addEventListener('focusout', event => {
  if (!navigation.contains(event.relatedTarget) && event.relatedTarget !== menu) showMenu(false);
});
document.addEventListener('click', event => {
  if (!menu.contains(event.target)) showMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && navigation.classList.contains('open')) {
    showMenu(false);
    menu.focus();
  }
});

const links = [...navigation.querySelectorAll('a')];
const sections = links.map(link => document.querySelector(link.hash));
function highlightSection() {
  const bottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
  const index = bottom ? sections.length - 1 : sections.findLastIndex(section => section.getBoundingClientRect().top <= 100);
  if (links[index]?.hasAttribute('aria-current')) return;
  links.forEach((link, i) => {
    if (i === index) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  });
}
window.addEventListener('scroll', highlightSection, { passive: true });
highlightSection();

for (const group of document.querySelectorAll('[data-switch]')) {
  const buttons = group.querySelectorAll('button[aria-controls]');
  for (const choice of buttons) {
    choice.addEventListener('click', () => {
      for (const button of buttons) {
        const selected = choice === button;
        button.setAttribute('aria-pressed', String(selected));
        document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
      }
    });
  }
}

const feedback = document.getElementById('feedback');
let clearFeedback;
for (const button of document.querySelectorAll('[data-copy]')) {
  const source = button.querySelector('code') || button.closest('.code-block').querySelector('pre');
  button.addEventListener('click', async () => {
    clearTimeout(clearFeedback);
    try {
      await navigator.clipboard.writeText(source.textContent);
      feedback.textContent = 'Copied to clipboard';
    } catch {
      const selection = window.getSelection();
      selection.selectAllChildren(source);
      feedback.textContent = 'Clipboard unavailable. Copy the selected text manually.';
    }
    clearFeedback = setTimeout(() => { feedback.textContent = ''; }, 2600);
  });
}

const search = document.getElementById('search');
const category = document.getElementById('category');
const count = document.getElementById('count');
const groups = document.querySelectorAll('.catalog section');

function filterTools() {
  const query = search.value.trim().toLowerCase();
  let matches = 0;
  for (const group of groups) {
    const included = !category.value || category.value === group.querySelector('h3').textContent;
    const rows = group.querySelectorAll('details');
    let visible = 0;
    for (const row of rows) {
      row.hidden = !included || !row.textContent.toLowerCase().includes(query);
      if (!row.hidden) visible++;
    }
    group.hidden = visible === 0;
    matches += visible;
  }
  count.textContent = matches === 0 ? 'No tools found. Try a different term or category.'
    : query || category.value ? `${matches} ${matches === 1 ? 'tool' : 'tools'} found` : '';
}
search.addEventListener('input', filterTools);
category.addEventListener('change', filterTools);
filterTools();
