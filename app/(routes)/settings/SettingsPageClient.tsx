'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import SyncSettings from '@/components/settings/SyncSettings';
import ProviderSettings from '@/components/settings/ProviderSettings';
import {
  getPlayerPreferences,
  savePlayerPreferences,
  type PlayerPreferences,
} from '@/lib/utils/player-preferences';
import {
  getSubtitlePreferences,
  saveSubtitlePreferences,
  type SubtitlePreferences,
  type SubtitleStyle,
} from '@/lib/utils/subtitle-preferences';
import {
  getRealDebridKey,
  saveRealDebridKey,
  clearRealDebridKey,
} from '@/lib/utils/realdebrid-preferences';
import styles from './SettingsPage.module.css';

type SettingsTab = 'sync' | 'providers' | 'playback' | 'subtitles' | 'upgrade';

export default function SettingsPageClient() {
  const [activeTab, setActiveTab] = useState<SettingsTab>('sync');

  const tabs: { id: SettingsTab; label: string; icon: React.ReactNode }[] = [
    {
      id: 'sync',
      label: 'Sync',
      icon: (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9" />
        </svg>
      ),
    },
    {
      id: 'providers',
      label: 'Providers',
      icon: (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-2 2 2 2 0 01-2-2v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83 0 2 2 0 010-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 01-2-2 2 2 0 012-2h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 010-2.83 2 2 0 012.83 0l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 012-2 2 2 0 012 2v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 0 2 2 0 010 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 012 2 2 2 0 01-2 2h-.09a1.65 1.65 0 00-1.51 1z" />
        </svg>
      ),
    },
    {
      id: 'playback',
      label: 'Playback',
      icon: (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <polygon points="5 3 19 12 5 21 5 3" />
        </svg>
      ),
    },
    {
      id: 'subtitles',
      label: 'Subtitles',
      icon: (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <line x1="6" y1="12" x2="18" y2="12" />
          <line x1="6" y1="16" x2="14" y2="16" />
        </svg>
      ),
    },
    {
      id: 'upgrade',
      label: 'Upgrade',
      icon: (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z" />
        </svg>
      ),
    },
  ];

  return (
    <div className={styles.container}>
      {/* Back Button */}
      <Link href="/" className={styles.backButton}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M19 12H5M12 19l-7-7 7-7" />
        </svg>
        <span>Back to Home</span>
      </Link>

      <div className={styles.header}>
        <h1 className={styles.title}>Settings</h1>
        <p className={styles.subtitle}>
          Customize your viewing experience
        </p>
      </div>

      <div className={styles.settingsLayout}>
        {/* Tab navigation - Sidebar */}
        <nav className={styles.tabNav}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              className={`${styles.tab} ${activeTab === tab.id ? styles.active : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </nav>

        {/* Tab content */}
        <div className={styles.content}>
          {activeTab === 'sync' && <SyncSettings />}
          {activeTab === 'providers' && <ProviderSettings />}
          {activeTab === 'playback' && <PlaybackSettings />}
          {activeTab === 'subtitles' && <SubtitleSettingsPanel />}
          {activeTab === 'upgrade' && <UpgradeSettings />}
        </div>
      </div>
    </div>
  );
}

// Playback settings component - wired to localStorage
function PlaybackSettings() {
  const [preferences, setPreferences] = useState<PlayerPreferences | null>(null);

  useEffect(() => {
    setPreferences(getPlayerPreferences());
  }, []);

  const updatePreference = <K extends keyof PlayerPreferences>(
    key: K,
    value: PlayerPreferences[K]
  ) => {
    if (!preferences) return;
    const updated = { ...preferences, [key]: value };
    setPreferences(updated);
    savePlayerPreferences(updated);
  };

  if (!preferences) {
    return <div className={styles.loading}>Loading...</div>;
  }

  return (
    <div className={styles.settingsCard}>
      <div className={styles.cardHeader}>
        <div className={styles.cardIconWrapper} style={{ background: 'linear-gradient(135deg, #22c55e, #16a34a)' }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
        </div>
        <div>
          <h2 className={styles.cardTitle}>Playback Settings</h2>
          <p className={styles.cardSubtitle}>Configure auto-play and episode navigation</p>
        </div>
      </div>

      <div className={styles.settingsList}>
        <div className={styles.settingItem}>
          <div className={styles.settingInfo}>
            <span className={styles.settingLabel}>Auto-play next episode</span>
            <span className={styles.settingDesc}>Automatically play the next episode when one ends</span>
          </div>
          <button
            className={`${styles.toggle} ${preferences.autoPlayNextEpisode ? styles.on : ''}`}
            onClick={() => updatePreference('autoPlayNextEpisode', !preferences.autoPlayNextEpisode)}
          >
            <span className={styles.toggleKnob} />
          </button>
        </div>

        {preferences.autoPlayNextEpisode && (
          <>
            <div className={styles.settingItem}>
              <div className={styles.settingInfo}>
                <span className={styles.settingLabel}>Countdown duration</span>
                <span className={styles.settingDesc}>Seconds before auto-playing next episode</span>
              </div>
              <select
                className={styles.select}
                value={preferences.autoPlayCountdown}
                onChange={(e) => updatePreference('autoPlayCountdown', Number(e.target.value))}
              >
                <option value={5}>5 seconds</option>
                <option value={10}>10 seconds</option>
                <option value={15}>15 seconds</option>
                <option value={20}>20 seconds</option>
                <option value={30}>30 seconds</option>
              </select>
            </div>

            <div className={styles.settingItem}>
              <div className={styles.settingInfo}>
                <span className={styles.settingLabel}>Show &quot;Up Next&quot; before end</span>
                <span className={styles.settingDesc}>When to show the next episode button</span>
              </div>
              <select
                className={styles.select}
                value={preferences.showNextEpisodeBeforeEnd}
                onChange={(e) => updatePreference('showNextEpisodeBeforeEnd', Number(e.target.value))}
              >
                <option value={30}>30 seconds</option>
                <option value={60}>1 minute</option>
                <option value={90}>1.5 minutes</option>
                <option value={120}>2 minutes</option>
                <option value={180}>3 minutes</option>
              </select>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// Subtitle settings component - wired to localStorage
function SubtitleSettingsPanel() {
  const [preferences, setPreferences] = useState<SubtitlePreferences | null>(null);

  useEffect(() => {
    setPreferences(getSubtitlePreferences());
  }, []);

  const updatePreference = <K extends keyof SubtitlePreferences>(
    key: K,
    value: SubtitlePreferences[K]
  ) => {
    if (!preferences) return;
    const updated = { ...preferences, [key]: value };
    setPreferences(updated);
    saveSubtitlePreferences(updated);
  };

  const updateStyle = <K extends keyof SubtitleStyle>(
    key: K,
    value: SubtitleStyle[K]
  ) => {
    if (!preferences) return;
    const updatedStyle = { ...preferences.style, [key]: value };
    const updated = { ...preferences, style: updatedStyle };
    setPreferences(updated);
    saveSubtitlePreferences(updated);
  };

  const handleLanguageChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value;
    const languageMap: Record<string, string> = {
      eng: 'English',
      spa: 'Spanish',
      fra: 'French',
      deu: 'German',
      ita: 'Italian',
      por: 'Portuguese',
      'por-br': 'Portuguese (Brazil)',
      jpn: 'Japanese',
      kor: 'Korean',
      zho: 'Chinese (Simplified)',
      'zho-tw': 'Chinese (Traditional)',
      ara: 'Arabic',
      rus: 'Russian',
      hin: 'Hindi',
      tha: 'Thai',
      vie: 'Vietnamese',
      ind: 'Indonesian',
      msa: 'Malay',
      tur: 'Turkish',
      pol: 'Polish',
      nld: 'Dutch',
      swe: 'Swedish',
      nor: 'Norwegian',
      dan: 'Danish',
      fin: 'Finnish',
      ces: 'Czech',
      hun: 'Hungarian',
      ron: 'Romanian',
      ell: 'Greek',
      heb: 'Hebrew',
      ukr: 'Ukrainian',
      ben: 'Bengali',
      tam: 'Tamil',
      tel: 'Telugu',
      fil: 'Filipino',
    };
    if (!preferences) return;
    const updated = { ...preferences, languageCode: value, languageName: languageMap[value] || value };
    setPreferences(updated);
    saveSubtitlePreferences(updated);
  };

  if (!preferences) {
    return <div className={styles.loading}>Loading...</div>;
  }

  return (
    <div className={styles.settingsCard}>
      <div className={styles.cardHeader}>
        <div className={styles.cardIconWrapper} style={{ background: 'linear-gradient(135deg, #3b82f6, #2563eb)' }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="2" y="4" width="20" height="16" rx="2" />
            <line x1="6" y1="12" x2="18" y2="12" />
            <line x1="6" y1="16" x2="14" y2="16" />
          </svg>
        </div>
        <div>
          <h2 className={styles.cardTitle}>Subtitle Settings</h2>
          <p className={styles.cardSubtitle}>Customize subtitle appearance and language</p>
        </div>
      </div>

      <div className={styles.settingsList}>
        <div className={styles.settingItem}>
          <div className={styles.settingInfo}>
            <span className={styles.settingLabel}>Enable subtitles by default</span>
            <span className={styles.settingDesc}>Automatically show subtitles when available</span>
          </div>
          <button
            className={`${styles.toggle} ${preferences.enabled ? styles.on : ''}`}
            onClick={() => updatePreference('enabled', !preferences.enabled)}
          >
            <span className={styles.toggleKnob} />
          </button>
        </div>

        <div className={styles.settingItem}>
          <div className={styles.settingInfo}>
            <span className={styles.settingLabel}>Default language</span>
            <span className={styles.settingDesc}>Preferred subtitle language</span>
          </div>
          <select
            className={styles.select}
            value={preferences.languageCode}
            onChange={handleLanguageChange}
          >
            <optgroup label="Popular">
              <option value="eng">English</option>
              <option value="spa">Spanish</option>
              <option value="fra">French</option>
              <option value="deu">German</option>
              <option value="por">Portuguese</option>
              <option value="por-br">Portuguese (Brazil)</option>
              <option value="jpn">Japanese</option>
              <option value="kor">Korean</option>
              <option value="zho">Chinese (Simplified)</option>
              <option value="zho-tw">Chinese (Traditional)</option>
            </optgroup>
            <optgroup label="Asian">
              <option value="hin">Hindi</option>
              <option value="tha">Thai</option>
              <option value="vie">Vietnamese</option>
              <option value="ind">Indonesian</option>
              <option value="msa">Malay</option>
              <option value="ben">Bengali</option>
              <option value="tam">Tamil</option>
              <option value="tel">Telugu</option>
              <option value="fil">Filipino</option>
            </optgroup>
            <optgroup label="European">
              <option value="ita">Italian</option>
              <option value="rus">Russian</option>
              <option value="tur">Turkish</option>
              <option value="pol">Polish</option>
              <option value="nld">Dutch</option>
              <option value="swe">Swedish</option>
              <option value="nor">Norwegian</option>
              <option value="dan">Danish</option>
              <option value="fin">Finnish</option>
              <option value="ces">Czech</option>
              <option value="hun">Hungarian</option>
              <option value="ron">Romanian</option>
              <option value="ell">Greek</option>
              <option value="ukr">Ukrainian</option>
            </optgroup>
            <optgroup label="Middle Eastern">
              <option value="ara">Arabic</option>
              <option value="heb">Hebrew</option>
            </optgroup>
          </select>
        </div>

        <div className={styles.settingItem}>
          <div className={styles.settingInfo}>
            <span className={styles.settingLabel}>Font size</span>
            <span className={styles.settingDesc}>{preferences.style.fontSize}%</span>
          </div>
          <input
            type="range"
            className={styles.slider}
            min={50}
            max={200}
            value={preferences.style.fontSize}
            onChange={(e) => updateStyle('fontSize', Number(e.target.value))}
          />
        </div>

        <div className={styles.settingItem}>
          <div className={styles.settingInfo}>
            <span className={styles.settingLabel}>Background opacity</span>
            <span className={styles.settingDesc}>{preferences.style.backgroundOpacity}%</span>
          </div>
          <input
            type="range"
            className={styles.slider}
            min={0}
            max={100}
            value={preferences.style.backgroundOpacity}
            onChange={(e) => updateStyle('backgroundOpacity', Number(e.target.value))}
          />
        </div>

        <div className={styles.settingItem}>
          <div className={styles.settingInfo}>
            <span className={styles.settingLabel}>Vertical position</span>
            <span className={styles.settingDesc}>{preferences.style.verticalPosition}% from top</span>
          </div>
          <input
            type="range"
            className={styles.slider}
            min={10}
            max={95}
            value={preferences.style.verticalPosition}
            onChange={(e) => updateStyle('verticalPosition', Number(e.target.value))}
          />
        </div>

        {/* Visual Preview Box */}
        <div className={styles.subtitlePreviewBox}>
          <div className={styles.previewLabel}>Preview</div>
          <div className={styles.previewScreen}>
            {/* Fake video content */}
            <div className={styles.previewContent}>
              <div className={styles.previewPlayIcon}>▶</div>
            </div>
            {/* Subtitle positioned based on verticalPosition */}
            <div
              className={styles.previewSubtitle}
              style={{
                top: `${preferences.style.verticalPosition}%`,
                fontSize: `${Math.max(10, preferences.style.fontSize * 0.12)}px`,
                backgroundColor: `rgba(0, 0, 0, ${preferences.style.backgroundOpacity / 100})`,
                color: preferences.style.textColor,
              }}
            >
              Sample subtitle text
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// Upgrade settings component - Real-Debrid API key management
function UpgradeSettings() {
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [isActive, setIsActive] = useState(false);
  const [isValidating, setIsValidating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState<string | null>(null);

  useEffect(() => {
    // Check if there's already a saved key
    const savedKey = getRealDebridKey();
    if (savedKey) {
      setApiKey(savedKey);
      setIsActive(true);
      // Validate the saved key
      validateKey(savedKey);
    }
  }, []);

  const validateKey = async (key: string) => {
    setIsValidating(true);
    setError(null);

    try {
      const response = await fetch('/api/realdebrid/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key }),
      });

      const data = await response.json();

      if (data.valid) {
        setIsActive(true);
        setUsername(data.username || null);
        saveRealDebridKey(key);
      } else {
        setError(data.error || 'Invalid API key');
        setIsActive(false);
      }
    } catch (err) {
      setError('Failed to validate API key');
      setIsActive(false);
    } finally {
      setIsValidating(false);
    }
  };

  const handleActivate = () => {
    if (!apiKey.trim()) {
      setError('Please enter an API key');
      return;
    }
    validateKey(apiKey.trim());
  };

  const handleDeactivate = () => {
    clearRealDebridKey();
    setApiKey('');
    setIsActive(false);
    setUsername(null);
    setError(null);
  };

  return (
    <div className={styles.settingsCard}>
      <div className={styles.cardHeader}>
        <div className={styles.cardIconWrapper} style={{ background: 'linear-gradient(135deg, #f59e0b, #d97706)' }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z" />
          </svg>
        </div>
        <div>
          <h2 className={styles.cardTitle}>Unlock 4K Streaming</h2>
          <p className={styles.cardSubtitle}>Enter your Real-Debrid API key for premium sources</p>
        </div>
      </div>

      <div className={styles.settingsList}>
        {/* Status indicator */}
        <div className={styles.settingItem}>
          <div className={styles.settingInfo}>
            <span className={styles.settingLabel}>Status</span>
            <span className={styles.settingDesc}>
              {isActive ? (
                <span style={{ color: '#4ade80' }}>
                  4K Unlocked {username && `(${username})`}
                </span>
              ) : (
                'Free Tier'
              )}
            </span>
          </div>
          <span
            style={{
              width: '12px',
              height: '12px',
              borderRadius: '50%',
              backgroundColor: isActive ? '#4ade80' : '#6b7280',
              boxShadow: isActive ? '0 0 8px rgba(74, 222, 128, 0.5)' : 'none',
            }}
          />
        </div>

        {/* API Key input */}
        <div className={styles.settingItem} style={{ flexDirection: 'column', alignItems: 'stretch', gap: '0.75rem' }}>
          <div className={styles.settingInfo}>
            <span className={styles.settingLabel}>Real-Debrid API Key</span>
            <span className={styles.settingDesc}>
              Get your key from{' '}
              <a
                href="https://real-debrid.com/apitoken"
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: '#a78bfa', textDecoration: 'underline' }}
              >
                real-debrid.com/apitoken
              </a>
            </span>
          </div>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <div style={{ flex: 1, position: 'relative' }}>
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Enter your API key..."
                disabled={isActive}
                style={{
                  width: '100%',
                  padding: '0.75rem 2.5rem 0.75rem 0.875rem',
                  background: 'rgba(0, 0, 0, 0.3)',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                  borderRadius: '8px',
                  color: 'white',
                  fontSize: '0.875rem',
                  outline: 'none',
                }}
              />
              <button
                onClick={() => setShowKey(!showKey)}
                style={{
                  position: 'absolute',
                  right: '0.5rem',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  color: 'rgba(255, 255, 255, 0.5)',
                  cursor: 'pointer',
                  padding: '0.25rem',
                }}
              >
                {showKey ? (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                    <line x1="1" y1="1" x2="23" y2="23" />
                  </svg>
                ) : (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </div>
            {isActive ? (
              <button
                onClick={handleDeactivate}
                style={{
                  padding: '0.75rem 1.25rem',
                  background: 'rgba(239, 68, 68, 0.2)',
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                  borderRadius: '8px',
                  color: '#f87171',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                Deactivate
              </button>
            ) : (
              <button
                onClick={handleActivate}
                disabled={isValidating}
                style={{
                  padding: '0.75rem 1.25rem',
                  background: isValidating
                    ? 'rgba(139, 92, 246, 0.3)'
                    : 'linear-gradient(135deg, #8b5cf6, #7c3aed)',
                  border: 'none',
                  borderRadius: '8px',
                  color: 'white',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                  cursor: isValidating ? 'not-allowed' : 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                {isValidating ? 'Validating...' : 'Activate'}
              </button>
            )}
          </div>
          {error && (
            <div
              style={{
                padding: '0.625rem 0.875rem',
                background: 'rgba(239, 68, 68, 0.1)',
                border: '1px solid rgba(239, 68, 68, 0.2)',
                borderRadius: '8px',
                color: '#f87171',
                fontSize: '0.8125rem',
              }}
            >
              {error}
            </div>
          )}
        </div>

        {/* Info section */}
        <div
          style={{
            margin: '0.5rem 0.75rem',
            padding: '1rem',
            background: 'rgba(139, 92, 246, 0.1)',
            border: '1px solid rgba(139, 92, 246, 0.2)',
            borderRadius: '12px',
          }}
        >
          <h4 style={{ color: 'white', fontSize: '0.9375rem', fontWeight: 600, marginBottom: '0.5rem' }}>
            What is Real-Debrid?
          </h4>
          <p style={{ color: 'rgba(255, 255, 255, 0.6)', fontSize: '0.8125rem', lineHeight: 1.5, marginBottom: '0.75rem' }}>
            Real-Debrid is a premium download service that provides access to high-quality 4K streams.
            With a Real-Debrid subscription, you get:
          </p>
          <ul style={{ color: 'rgba(255, 255, 255, 0.6)', fontSize: '0.8125rem', lineHeight: 1.8, paddingLeft: '1.25rem', margin: 0 }}>
            <li>4K and 1080p quality streams</li>
            <li>Faster and more reliable sources</li>
            <li>Access to premium content</li>
            <li>Priority over free sources</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
