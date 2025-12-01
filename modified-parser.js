import puppeteer from 'puppeteer';
import fs from 'fs';
import { URL } from 'url';

const BASE_URL = process.argv[1] ? process.argv[1] : 'https://clutch.co/developers/shopify';
const START_PAGE = process.argv[2] ? parseInt(process.argv[2], 10) : 1;
const CONCURRENT_CARDS = process.argv[3] ? parseInt(process.argv[3], 10) : 1;
const RESULT_FILE = process.argv[4] ? process.argv[4] : 'result.json';
const TOTAL_PAGES = process.argv[5] ? parseInt(process.argv[5], 10) : 10;

let existingResults = [];
if (fs.existsSync(RESULT_FILE)) {
  try {
    const data = fs.readFileSync(RESULT_FILE, 'utf8');
    existingResults = JSON.parse(data);
  } catch (e) {
    console.log('Failed to load existing results, starting fresh');
  }
}

const processedDomains = new Set(existingResults.map(r => r.domain?.toLowerCase()));

function saveResults(results) {
  fs.writeFileSync(RESULT_FILE, JSON.stringify(results, null, 2), 'utf8');
}

function extractDomain(url) {
  try {
    const urlObj = new URL(url);
    return urlObj.hostname.replace(/^www\./, '');
  } catch (e) {
    return null;
  }
}

function extractUrlFromRedirect(redirectUrl) {
  try {
    const url = new URL(redirectUrl);
    const uParam = url.searchParams.get('u');
    if (uParam) {
      return decodeURIComponent(uParam);
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function getFinalUrl(page, redirectUrl) {
  try {
    const extractedUrl = extractUrlFromRedirect(redirectUrl);
    if (extractedUrl) {
      return extractedUrl;
    }
    
    const response = await page.goto(redirectUrl, { 
      waitUntil: 'networkidle2',
      timeout: 30000 
    });
    return response.url();
  } catch (e) {
    console.error(`Error processing redirect ${redirectUrl}:`, e.message);
    return extractUrlFromRedirect(redirectUrl);
  }
}

async function extractCardData(page, cardIndex) {
  return await page.evaluate((index) => {
    const cards = document.querySelectorAll('li.provider-list-item');
    if (index >= cards.length) return null;
    
    const card = cards[index];
    
    const titleElement = card.querySelector('a.provider__title-link[data-link_text="Profile Title"]');
    if (!titleElement) return null;
    
    const name = titleElement.textContent.trim();
    
    const visitWebsiteButtons = card.querySelectorAll('a.website-link__item');
    let visitWebsiteHref = null;
    
    for (const btn of visitWebsiteButtons) {
      if (btn.textContent.trim() === 'Visit Website') {
        visitWebsiteHref = btn.getAttribute('href') || btn.getAttribute('data-link');
        break;
      }
    }
    
    let profileUrl = null;
    if (!visitWebsiteHref) {
      const viewProfileButtons = card.querySelectorAll('a.provider__cta-link');
      for (const btn of viewProfileButtons) {
        if (btn.textContent.trim() === 'View Profile') {
          profileUrl = btn.getAttribute('href');
          break;
        }
      }
    }
    
    return {
      name,
      visitWebsiteHref,
      profileUrl
    };
  }, cardIndex);
}

async function processCard(workerPage, mainPage, cardIndex, currentPageUrl) {
  try {
    const cardData = await mainPage.evaluate((index) => {
      const cards = document.querySelectorAll('li.provider-list-item');
      if (index >= cards.length) return null;
      
      const card = cards[index];
      
      const titleElement = card.querySelector('a.provider__title-link[data-link_text="Profile Title"]');
      if (!titleElement) return null;
      
      const name = titleElement.textContent.trim();
      
      const visitWebsiteButtons = card.querySelectorAll('a.website-link__item');
      let visitWebsiteHref = null;
      
      for (const btn of visitWebsiteButtons) {
        if (btn.textContent.trim() === 'Visit Website') {
          visitWebsiteHref = btn.getAttribute('href') || btn.getAttribute('data-link');
          break;
        }
      }
      
      let profileUrl = null;
      if (!visitWebsiteHref) {
        const viewProfileButtons = card.querySelectorAll('a.provider__cta-link');
        for (const btn of viewProfileButtons) {
          if (btn.textContent.trim() === 'View Profile') {
            profileUrl = btn.getAttribute('href');
            break;
          }
        }
      }
      
      return {
        name,
        visitWebsiteHref,
        profileUrl
      };
    }, cardIndex);
    
    if (!cardData || !cardData.name) {
      return null;
    }
    
    let domain = null;
    
    if (cardData.visitWebsiteHref) {
      const finalUrl = await getFinalUrl(workerPage, cardData.visitWebsiteHref);
      if (finalUrl) {
        domain = extractDomain(finalUrl);
      }
    } else if (cardData.profileUrl) {
      const fullProfileUrl = cardData.profileUrl.startsWith('http') 
        ? cardData.profileUrl 
        : `https://clutch.co${cardData.profileUrl}`;
      
      try {
        await workerPage.goto(fullProfileUrl, { waitUntil: 'networkidle2', timeout: 30000 });
        
        const profileData = await workerPage.evaluate(() => {
          let profileVisitButton = document.querySelector('a.sg-button-v2.website-link__item.sg-button-v2--secondary.sg-button-v2--small');
          
          if (!profileVisitButton) {
            const allWebsiteLinks = document.querySelectorAll('a.website-link__item');
            for (const link of allWebsiteLinks) {
              if (link.textContent.trim() === 'Visit Website') {
                profileVisitButton = link;
                break;
              }
            }
          }
          
          if (profileVisitButton) {
            return profileVisitButton.getAttribute('href') || profileVisitButton.getAttribute('data-link');
          }
          return null;
        });
        
        if (profileData) {
          const finalUrl = await getFinalUrl(workerPage, profileData);
          if (finalUrl) {
            domain = extractDomain(finalUrl);
          }
        }
      } catch (e) {
        console.error(`Error processing profile ${fullProfileUrl}:`, e.message);
      }
    }
    
    if (cardData.name && domain) {
      return { name: cardData.name, domain };
    }
    
    return null;
  } catch (e) {
    console.error(`Error processing card ${cardIndex}:`, e.message);
    return null;
  }
}

async function processBatch(mainPage, workerPages, cardIndices, currentPageUrl) {
  const promises = cardIndices.map((cardIndex, workerIndex) => 
    processCard(workerPages[workerIndex], mainPage, cardIndex, currentPageUrl)
  );
  
  const results = await Promise.allSettled(promises);
  
  return results.map((result, index) => {
    if (result.status === 'fulfilled') {
      return result.value;
    } else {
      console.error(`Error processing card ${cardIndices[index]}:`, result.reason);
      return null;
    }
  });
}

async function parsePage(mainPage, workerPages, pageNumber) {
  const url = pageNumber === 1 ? BASE_URL : `${BASE_URL}?page=${pageNumber}`;
  
  console.log(`Processing page ${pageNumber}...`);
  
  try {
    await mainPage.goto(url, { 
      waitUntil: 'networkidle2',
      timeout: 60000 
    });
    
    await mainPage.waitForSelector('li.provider-list-item', { timeout: 30000 });
    
    const cardsCount = await mainPage.evaluate(() => {
      return document.querySelectorAll('li.provider-list-item').length;
    });
    
    console.log(`Found ${cardsCount} cards on page ${pageNumber}`);
    
    const pageResults = [];
    const currentPageUrl = mainPage.url();
    
    for (let i = 0; i < cardsCount; i += CONCURRENT_CARDS) {
      const batchIndices = [];
      for (let j = 0; j < CONCURRENT_CARDS && (i + j) < cardsCount; j++) {
        batchIndices.push(i + j);
      }
      
      const batchResults = await processBatch(mainPage, workerPages, batchIndices, currentPageUrl);
      
      for (const result of batchResults) {
        if (result) {
          const domainLower = result.domain.toLowerCase();
          
          if (!processedDomains.has(domainLower)) {
            processedDomains.add(domainLower);
            pageResults.push(result);
            existingResults.push(result);
            
            console.log(`✓ Processed: ${result.name} - ${result.domain}`);
          } else {
            console.log(`⊘ Skipped duplicate: ${result.name} - ${result.domain}`);
          }
        }
      }
      
      if (i + CONCURRENT_CARDS < cardsCount) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    
    if (pageResults.length > 0) {
      saveResults(existingResults);
      console.log(`Saved ${pageResults.length} new results from page ${pageNumber}`);
    }
    
    return pageResults;
  } catch (e) {
    console.error(`Error processing page ${pageNumber}:`, e.message);
    return [];
  }
}

async function main() {
  const startPage = Math.max(1, Math.min(START_PAGE, TOTAL_PAGES));
  console.log(`Starting parser from page ${startPage}...`);
  
  const browser = await puppeteer.launch({
    headless: false,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
    ],
    defaultViewport: {
      width: 1920,
      height: 1080
    }
  });
  
  const mainPage = await browser.newPage();
  await mainPage.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
  
  const workerPages = [];
  for (let i = 0; i < CONCURRENT_CARDS; i++) {
    const workerPage = await browser.newPage();
    await workerPage.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    workerPages.push(workerPage);
  }
  
  try {
    for (let pageNum = startPage; pageNum <= TOTAL_PAGES; pageNum++) {
      const results = await parsePage(mainPage, workerPages, pageNum);
      
      if (pageNum < TOTAL_PAGES) {
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }
    
    console.log(`\nParsing completed! Total processed: ${existingResults.length} unique records`);
    console.log(`Results saved to ${RESULT_FILE}`);
    
  } catch (e) {
    console.error('Critical error:', e);
  } finally {
    await Promise.all(workerPages.map(page => page.close()));
    await mainPage.close();
    await browser.close();
  }
}

main().catch(console.error);
