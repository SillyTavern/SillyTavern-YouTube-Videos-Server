import { Router } from 'express';
import { Chalk } from 'chalk';
import YTDlpWrap from 'yt-dlp-wrap';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';

interface PluginInfo {
    id: string;
    name: string;
    description: string;
}

interface Plugin {
    init: (router: Router) => Promise<void>;
    exit: () => Promise<void>;
    info: PluginInfo;
}

interface VideoInfo {
    id: string;
    title: string;
    url: string;
    thumbnail: string;
    duration: number;
    description: string;
    uploader: string;
    view_count: number;
    upload_date: string;
    cached_at?: number;
}

const chalk = new Chalk();
const MODULE_NAME = '[SillyTavern-YouTube-Videos-Server]';
const INFO_CACHE = new Map<string, VideoInfo>();
const PENDING_REQUESTS = new Map<string, Promise<VideoInfo>>();
const CACHE_DURATION = 9 * 60 * 1000;  // 9 minutes in milliseconds (YouTube's usual duration is 10, better safe than sorry)
const UPDATE_INTERVAL = 30 * 24 * 60 * 60 * 1000; // 30 days in milliseconds

/**
 * Get the YouTube video ID from a YouTube URL.
 * @param url YouTube URL
 * @returns YouTube video ID or null
 */
function getYouTubeId(url: string): string | null {
    const regex = /(http:\/\/|https:\/\/)?(youtu.*be.*)\/(watch\?v=|embed\/|v|shorts|)(.*?((?=[&#?])|$))/gm;
    const match = regex.exec(url);
    if (match) {
        return match[4];
    }
    return null;
}

/**
 * Get the direct video URL from a YouTube video URL.
 * @param url YouTube video URL
 * @returns Promise that resolves to the direct video URL
 */
async function getYouTubeVideoUrl(url: string): Promise<string> {
    const videoInfo = await getVideoInfo(url);
    const videoUrl = videoInfo?.url;

    if (!videoUrl) {
        throw new Error('Failed to get video URL');
    }

    console.log(chalk.green(MODULE_NAME), 'Video URL:', videoUrl);
    return videoUrl;
}

/**
 * Get the path to the yt-dlp binary, downloading it if necessary.
 * @returns Path to the yt-dlp binary.
 */
async function getBinaryPath(): Promise<string> {
    const fileName = 'yt-dlp' + (os.platform() === 'win32' ? '.exe' : '');
    const filePath = path.join(__dirname, fileName);
    const lastUpdateThreshold = Date.now() - UPDATE_INTERVAL;
    if (fs.existsSync(filePath) && fs.statSync(filePath).mtimeMs < lastUpdateThreshold) {
        console.log(chalk.yellow(MODULE_NAME), 'yt-dlp binary is outdated, re-downloading');
        await fs.promises.unlink(filePath);
    }
    if (!fs.existsSync(filePath)) {
        console.log(chalk.green(MODULE_NAME), 'Downloading yt-dlp');
        await YTDlpWrap.downloadFromGithub(filePath);
    }
    return filePath;
}

/**
 * Get video information from a YouTube video URL.
 * @param url YouTube video URL
 * @returns Promise that resolves to video information
 */
async function getVideoInfo(url: string): Promise<VideoInfo> {
    const videoId = getYouTubeId(url);

    // Use videoId as cache key when available, otherwise fall back to URL
    const cacheKey = videoId || url;

    // Check cache first
    if (INFO_CACHE.has(cacheKey)) {
        const cachedInfo = INFO_CACHE.get(cacheKey);
        if (cachedInfo && cachedInfo.cached_at && Date.now() - cachedInfo.cached_at < CACHE_DURATION) {
            console.log(chalk.green(MODULE_NAME), 'Using cached info for:', cacheKey);
            return cachedInfo;
        }
    }

    // Check if we already have a pending request for this URL
    if (PENDING_REQUESTS.has(cacheKey)) {
        console.log(chalk.yellow(MODULE_NAME), 'Info request already in progress for:', url);
        return PENDING_REQUESTS.get(cacheKey)!;
    }

    if (!videoId) {
        console.warn(chalk.yellow(MODULE_NAME), 'Unrecognized URL format. It might not be a YouTube video.', url);
    }

    // Create a new promise for this request
    const promise = (async () => {
        try {
            console.log(chalk.green(MODULE_NAME), 'Getting YouTube video:', cacheKey);
            const filePath = await getBinaryPath();
            const ytDlpWrap = new YTDlpWrap(filePath);
            const videoInfo = await ytDlpWrap.getVideoInfo(url);
            const cachedVideoInfo = { ...videoInfo, cached_at: Date.now() };
            INFO_CACHE.set(cacheKey, cachedVideoInfo);
            return videoInfo;
        } finally {
            // Clean up the pending request after completion
            setTimeout(() => {
                PENDING_REQUESTS.delete(cacheKey);
            }, 1000); // Keep it for 1 second to handle rapid re-requests
        }
    })();

    PENDING_REQUESTS.set(cacheKey, promise);
    return promise;
}

/**
 * Initialize the plugin.
 * @param router Express Router
 */
export async function init(router: Router): Promise<void> {
    router.post('/probe', (_req, res) => {
        return res.sendStatus(204);
    });
    // Regular expressions work in Express 4 and 5. The syntax of wildcards in route strings differs.
    router.get(/^\/play\/(.*)$/, async (req, res) => {
        try {
            if (!req.query.url && !req.params[0]) {
                return res.status(400).send('Bad Request');
            }
            const url = (req.params[0] || req.query.url) as string;
            const videoUrl = await getYouTubeVideoUrl(url);
            return res.location(videoUrl).sendStatus(302);
        } catch (error) {
            console.error(chalk.red(MODULE_NAME), 'Download failed', error);
            return res.status(500).send('Internal Server Error');
        }
    });
    router.get(/^\/info\/(.*)$/, async (req, res) => {
        try {
            if (!req.query.url && !req.params[0]) {
                return res.status(400).send('Bad Request');
            }
            const url = (req.params[0] || req.query.url) as string;
            const videoInfo = await getVideoInfo(url);
            return res.send(videoInfo);
        } catch (error) {
            console.error(chalk.red(MODULE_NAME), 'Download failed', error);
            return res.status(500).send('Internal Server Error');
        }
    });

    console.log(chalk.green(MODULE_NAME), 'Plugin loaded!');
}

/**
 * Exit the plugin, cleaning up resources.
 */
export async function exit(): Promise<void> {
    // Clean up any pending requests
    PENDING_REQUESTS.clear();
    INFO_CACHE.clear();

    console.log(chalk.yellow(MODULE_NAME), 'Plugin exited');
}

export const info: PluginInfo = {
    id: 'youtube',
    name: 'YouTube Videos',
    description: 'Extract a direct video URL to a YouTube video.',
};

const plugin: Plugin = {
    init,
    exit,
    info,
};

export default plugin;
