#!/usr/bin/env python3
"""
Capture screenshots of CareDesk CRM case workflow for PDF documentation.
"""
import asyncio
import os
from playwright.async_api import async_playwright

SCREENSHOTS_DIR = "workflow_screenshots"
os.makedirs(SCREENSHOTS_DIR, exist_ok=True)

async def capture_workflow():
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context(
            viewport={'width': 1440, 'height': 900},
            device_scale_factor=2
        )
        page = await context.new_page()
        
        # Enable console logging (with Unicode handling)
        def handle_console(msg):
            try:
                print(f"[CONSOLE] {msg.type}: {msg.text}")
            except UnicodeEncodeError:
                pass
        page.on("console", handle_console)
        page.on("pageerror", lambda err: print(f"[ERROR] {err}"))
        
        try:
            # 1. Login page - start here and wait for demo to initialize
            print("Navigating to login page...")
            await page.goto("http://localhost:3002", wait_until="networkidle")
            # Wait for demo initialization (PGlite seeding) - seeding takes ~45 seconds
            print("Waiting for demo to initialize and seed database (this may take 50-60 seconds)...")
            await page.wait_for_timeout(60000)
            
            # Log in as a demo user (click on a staff card)
            print("Logging in as demo user...")
            # The login page has staff cards with class 'login-staff-card' containing buttons
            staff_cards = await page.locator('.login-staff-card').all()
            print(f"Found {len(staff_cards)} staff cards")
            if staff_cards:
                # Click the first staff card's button
                staff_button = staff_cards[0].locator('button').first
                if await staff_button.count() > 0:
                    await staff_button.click()
                    print("Clicked first staff card button")
                else:
                    # Click the card itself
                    await staff_cards[0].click()
                    print("Clicked first staff card")
            else:
                # Fallback: try to find any button in the staff list
                staff_buttons = await page.locator('.dept-staff button, .staff-list button, [role="button"]:has-text("Agent")').all()
                if staff_buttons:
                    await staff_buttons[0].click()
                    print("Clicked fallback staff button")
                else:
                    print("No staff login elements found")
            
            await page.wait_for_timeout(5000)  # Wait for login and redirect
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/01_login.png", full_page=True)
            print("Captured: 01_login.png")
            
            # Helper function for SPA navigation
            async def spa_navigate(path, screenshot_name):
                print(f"Navigating to {path}...")
                # Find and click the nav link
                nav_link = page.locator(f'nav a[href="{path}"]').first
                if await nav_link.count() == 0:
                    nav_link = page.locator(f'nav a[href="#{path}"]').first
                if await nav_link.count() == 0:
                    nav_link = page.locator(f'a[href="{path}"]').first
                
                if await nav_link.count() > 0:
                    # Click and wait for URL change (SPA navigation)
                    await nav_link.click()
                    try:
                        await page.wait_for_url(f"**{path}**", timeout=10000)
                    except:
                        pass
                else:
                    # Fallback: use history.pushState
                    await page.evaluate(f"() => {{ history.pushState(null, '', '{path}'); window.dispatchEvent(new PopStateEvent('popstate')); }}")
                
                await page.wait_for_timeout(8000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/{screenshot_name}", full_page=True)
                print(f"Captured: {screenshot_name}")
            
            # 2. Navigate to cases
            await spa_navigate("/cases", "02_cases_list.png")
            
            # 3. Click on first case to open CaseDetail
            print("Looking for case rows...")
            await page.wait_for_timeout(3000)  # Wait for cases list to render
            
            # Debug: dump all table rows and cards
            all_tr = await page.locator('tr').all()
            print(f"Found {len(all_tr)} total <tr> elements")
            all_cards = await page.locator('[class*="card"]').all()
            print(f"Found {len(all_cards)} elements with 'card' in class")
            for i, card in enumerate(all_cards):
                class_attr = await card.get_attribute('class')
                print(f"  Card {i}: class='{class_attr}'")
            all_clickable = await page.locator('[class*="click"]').all()
            print(f"Found {len(all_clickable)} elements with 'click' in class")
            
            # Cases are rendered as clickable table rows with className="click"
            case_rows = await page.locator('tr.click').all()
            print(f"Found {len(case_rows)} case rows with tr.click")
            
            # Also try other selectors
            if len(case_rows) == 0:
                case_rows = await page.locator('tbody tr').all()
                print(f"Found {len(case_rows)} case rows with tbody tr")
            if len(case_rows) == 0:
                case_rows = await page.locator('table tbody tr').all()
                print(f"Found {len(case_rows)} case rows with table tbody tr")
            if len(case_rows) == 0:
                case_rows = await page.locator('.cs-table tbody tr').all()
                print(f"Found {len(case_rows)} case rows with .cs-table tbody tr")
            
            # Try CaseCard components (mobile/card view) - look for any element with 'card' in class that's clickable
            case_cards = await page.locator('[class*="card"]').all()
            print(f"Found {len(case_cards)} case cards with 'card' in class")
            
            # Try clicking on table rows that have onClick (any tr in tbody of a table)
            if len(case_rows) == 0 and len(case_cards) > 0:
                print(f"Clicking first card element (class='{await case_cards[0].get_attribute('class')}')...")
                await case_cards[0].click()
                await page.wait_for_load_state("networkidle")
                await page.wait_for_timeout(5000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/03_case_detail.png", full_page=True)
                print("Captured: 03_case_detail.png")
                
                # 4. Capture Console tab if available
                print("Looking for Console tab...")
                console_tab = page.locator('button:has-text("Console"), a:has-text("Console"), [role="tab"]:has-text("Console")').first
                if await console_tab.count() > 0:
                    await console_tab.click()
                    await page.wait_for_timeout(3000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/04_console_tab.png", full_page=True)
                    print("Captured: 04_console_tab.png")
                
                # 5. Capture Transition tab if available
                print("Looking for Transition tab...")
                transition_tab = page.locator('button:has-text("Transition"), a:has-text("Transition"), [role="tab"]:has-text("Transition")').first
                if await transition_tab.count() > 0:
                    await transition_tab.click()
                    await page.wait_for_timeout(3000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/05_transition_tab.png", full_page=True)
                    print("Captured: 05_transition_tab.png")
                
                # 6. Capture Checklist tab if available
                print("Looking for Checklist tab...")
                checklist_tab = page.locator('button:has-text("Checklist"), a:has-text("Checklist"), [role="tab"]:has-text("Checklist")').first
                if await checklist_tab.count() > 0:
                    await checklist_tab.click()
                    await page.wait_for_timeout(3000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/06_checklist_tab.png", full_page=True)
                    print("Captured: 06_checklist_tab.png")
            elif case_rows:
                print("Clicking first case row...")
                await case_rows[0].click()
                await page.wait_for_load_state("networkidle")
                await page.wait_for_timeout(5000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/03_case_detail.png", full_page=True)
                print("Captured: 03_case_detail.png")
                
                # 4. Capture Console tab if available
                print("Looking for Console tab...")
                console_tab = page.locator('button:has-text("Console"), a:has-text("Console"), [role="tab"]:has-text("Console")').first
                if await console_tab.count() > 0:
                    await console_tab.click()
                    await page.wait_for_timeout(3000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/04_console_tab.png", full_page=True)
                    print("Captured: 04_console_tab.png")
                
                # 5. Capture Transition tab if available
                print("Looking for Transition tab...")
                transition_tab = page.locator('button:has-text("Transition"), a:has-text("Transition"), [role="tab"]:has-text("Transition")').first
                if await transition_tab.count() > 0:
                    await transition_tab.click()
                    await page.wait_for_timeout(3000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/05_transition_tab.png", full_page=True)
                    print("Captured: 05_transition_tab.png")
                
                # 6. Capture Checklist tab if available
                print("Looking for Checklist tab...")
                checklist_tab = page.locator('button:has-text("Checklist"), a:has-text("Checklist"), [role="tab"]:has-text("Checklist")').first
                if await checklist_tab.count() > 0:
                    await checklist_tab.click()
                    await page.wait_for_timeout(3000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/06_checklist_tab.png", full_page=True)
                    print("Captured: 06_checklist_tab.png")
            else:
                print("No case rows or cards found - cases list may be empty")
                # Take a screenshot of what's there for debugging
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/debug_cases_list.png", full_page=True)
                print("Captured debug_cases_list.png")
            
            # 7. Navigate to Console (Agent Console)
            await spa_navigate("/console", "07_agent_console.png")
            
            # 8. Navigate to Leads
            await spa_navigate("/leads", "08_leads.png")
            
            # 9. Navigate to Ward Requests
            await spa_navigate("/ward-requests", "09_ward_requests.png")
            
            # 10. Navigate to Settings
            await spa_navigate("/settings", "10_settings.png")
            
            # 11. Navigate to MIS/Dashboard
            await spa_navigate("/mis", "11_mis.png")
            
        except Exception as e:
            print(f"Error during capture: {e}")
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/error_state.png", full_page=True)
        
        await browser.close()
        print(f"\nAll screenshots saved to {SCREENSHOTS_DIR}/")

if __name__ == "__main__":
    asyncio.run(capture_workflow())