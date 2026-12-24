// Set this to your deployed Workers URL, e.g. 'https://keeper.<your-subdomain>.workers.dev'.
// If left empty, enter the server URL in the extension's options page instead.
const DEFAULT_SERVER = '';

let currentTab;

// Get current tab
chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  currentTab = tabs[0];
});

// Get server URL from storage
async function getServerUrl() {
  return new Promise((resolve) => {
    chrome.storage.local.get('serverUrl', (result) => {
      resolve(result.serverUrl || DEFAULT_SERVER);
    });
  });
}

// Get auth token from storage
async function getAuthToken() {
  return new Promise((resolve) => {
    chrome.storage.local.get('authToken', (result) => {
      resolve(result.authToken || '');
    });
  });
}

// Show status message
function showStatus(message, type) {
  const status = document.getElementById('status');
  status.textContent = message;
  status.className = `status ${type}`;
  status.style.display = 'block';

  setTimeout(() => {
    status.style.display = 'none';
  }, 3000);
}

// Save article
document.getElementById('saveBtn').addEventListener('click', async () => {
  const tagsInput = document.getElementById('tags').value.trim();
  const tags = tagsInput ? tagsInput.split(',').map(t => t.trim()).filter(t => t) : [];
  // "Already read": saved straight to the Read view (an article that is
  // already saved is marked read too).
  const read = document.getElementById('alreadyRead').checked;

  const serverUrl = await getServerUrl();
  const authToken = await getAuthToken();
  if (!serverUrl) {
    showStatus('Set your Keeper server URL in the extension options first', 'error');
    return;
  }

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

    const response = await fetch(`${serverUrl}/api/articles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: currentTab.url,
        // Used only if the site blocks Keeper's fetch (paywalled news sites).
        ...(currentTab.title ? { titleHint: currentTab.title } : {}),
        tags,
        ...(read ? { readingStatus: 'read' } : {})
      })
    });

    if (response.status === 409) {
      showStatus(read ? 'Already in Keeper — marked read' : 'Article already exists', read ? 'success' : 'error');
      return;
    }

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Failed to save');
    }

    showStatus(read ? 'Saved to Read' : 'Saved to My list', 'success');
    document.getElementById('tags').value = '';
    document.getElementById('alreadyRead').checked = false;

    // Close popup after success
    setTimeout(() => {
      window.close();
    }, 1000);

  } catch (error) {
    showStatus(`Error: ${error.message}`, 'error');
  }
});

// Open Keeper
document.getElementById('openBtn').addEventListener('click', async () => {
  const serverUrl = await getServerUrl();
  if (!serverUrl) {
    showStatus('Set your Keeper server URL in the extension options first', 'error');
    return;
  }
  chrome.tabs.create({ url: serverUrl });
});

// Open options
document.getElementById('optionsLink').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
