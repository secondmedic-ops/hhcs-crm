#!/usr/bin/env python3
"""
Capture screenshots of CareDesk CRM case creation and stage transition workflow.
"""
import asyncio
import os
from playwright.async_api import async_playwright

SCREENSHOTS_DIR = "workflow_screenshots_stages"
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
            # 1. Login page - wait for demo to initialize and seed database
            print("Navigating to login page...")
            await page.goto("http://localhost:3002", wait_until="networkidle")
            print("Waiting for demo to initialize and seed database (60 seconds)...")
            await page.wait_for_timeout(60000)
            
            # Log in as an agent
            print("Logging in as agent...")
            staff_cards = await page.locator('.login-staff-card').all()
            if staff_cards:
                staff_button = staff_cards[0].locator('button').first
                if await staff_button.count() > 0:
                    await staff_button.click()
                else:
                    await staff_cards[0].click()
            await page.wait_for_timeout(5000)
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/01_login.png", full_page=True)
            print("Captured: 01_login.png")
            
            # 2. Agent Console - Create new enquiry
            print("Navigating to Agent Console...")
            await page.goto("http://localhost:3002/console?new=1", wait_until="networkidle")
            await page.wait_for_timeout(5000)
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/02_console_new_enquiry.png", full_page=True)
            print("Captured: 02_console_new_enquiry.png")
            
            # 3. Fill in patient details and service
            print("Filling patient details...")
            # Fill patient name
            patient_name = page.locator('input[placeholder*="Patient"], input[name*="patient"], input[aria-label*="patient"]').first
            if await patient_name.count() > 0:
                await patient_name.fill("Test Patient - Workflow Demo")
            
            # Fill phone
            phone = page.locator('input[placeholder*="Phone"], input[name*="phone"], input[aria-label*="phone"]').first
            if await phone.count() > 0:
                await phone.fill("9876543210")
            
            # Select a service - click on service selector
            service_selector = page.locator('button:has-text("Add service"), button:has-text("Select service"), [role="button"]:has-text("Service")').first
            if await service_selector.count() > 0:
                await service_selector.click()
                await page.wait_for_timeout(2000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/03_service_selection.png", full_page=True)
                print("Captured: 03_service_selection.png")
                
                # Select first service
                service_option = page.locator('[role="option"], .service-option, button:has-text("ECG"), button:has-text("Lab"), button:has-text("Nursing")').first
                if await service_option.count() > 0:
                    await service_option.click()
                    await page.wait_for_timeout(2000)
            
            # 4. Submit the enquiry - create the case
            print("Creating the case...")
            create_btn = page.locator('button:has-text("Create"), button:has-text("Save"), button:has-text("Submit"), button.kind-primary').first
            if await create_btn.count() > 0:
                await create_btn.click()
                await page.wait_for_load_state("networkidle")
                await page.wait_for_timeout(5000)
            
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/04_case_created_enquiry_stage.png", full_page=True)
            print("Captured: 04_case_created_enquiry_stage.png")
            
            # 5. Navigate to Cases list to see the new case
            print("Navigating to Cases list...")
            await page.goto("http://localhost:3002/cases", wait_until="networkidle")
            await page.wait_for_timeout(5000)
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/05_cases_list_with_new.png", full_page=True)
            print("Captured: 05_cases_list_with_new.png")
            
            # 6. Open the case detail
            print("Opening case detail...")
            case_rows = await page.locator('tr.click').all()
            if case_rows:
                await case_rows[0].click()
                await page.wait_for_load_state("networkidle")
                await page.wait_for_timeout(5000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/06_case_detail_enquiry.png", full_page=True)
                print("Captured: 06_case_detail_enquiry.png")
                
                # 7. Show stage transition UI - look for stage changer
                print("Looking for stage transition controls...")
                # The stage badge or dropdown
                stage_elements = await page.locator('[class*="stage"], button:has-text("Stage"), select[name*="stage"]').all()
                for i, el in enumerate(stage_elements):
                    class_attr = await el.get_attribute('class')
                    tag = await el.evaluate('el => el.tagName')
                    print(f"  Stage element {i}: <{tag}> class='{class_attr}'")
                
                # Try to find and click stage dropdown
                stage_select = page.locator('select[name*="stage"], [role="combobox"]:has-text("Stage"), button:has-text("enquiry")').first
                if await stage_select.count() > 0:
                    await stage_select.click()
                    await page.wait_for_timeout(1000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/07_stage_dropdown.png", full_page=True)
                    print("Captured: 07_stage_dropdown.png")
                    
                    # Select pricing stage
                    pricing_option = page.locator('[role="option"]:has-text("pricing"), option[value="pricing"]').first
                    if await pricing_option.count() > 0:
                        await pricing_option.click()
                        await page.wait_for_timeout(2000)
                
            # 8. Console tab - pricing stage actions
            print("Checking Console tab for pricing...")
            console_tab = page.locator('button:has-text("Console"), [role="tab"]:has-text("Console")').first
            if await console_tab.count() > 0:
                await console_tab.click()
                await page.wait_for_timeout(3000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/08_console_pricing.png", full_page=True)
                print("Captured: 08_console_pricing.png")
                
                # Look for quote/pricing actions
                quote_btn = page.locator('button:has-text("Quote"), button:has-text("Send quote"), button:has-text("Pricing")').first
                if await quote_btn.count() > 0:
                    await quote_btn.click()
                    await page.wait_for_timeout(2000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/09_send_quote_modal.png", full_page=True)
                    print("Captured: 09_send_quote_modal.png")
                    
                    # Close modal
                    close_btn = page.locator('button:has-text("Cancel"), button:has-text("Close"), [aria-label="Close"]').first
                    if await close_btn.count() > 0:
                        await close_btn.click()
                        await page.wait_for_timeout(1000)
            
            # 9. Transition to booking stage
            print("Transitioning to booking stage...")
            # Go back to case detail and change stage
            await page.goto(page.url, wait_until="networkidle")
            await page.wait_for_timeout(2000)
            
            stage_select = page.locator('select[name*="stage"], [role="combobox"]:has-text("Stage")').first
            if await stage_select.count() > 0:
                await stage_select.click()
                await page.wait_for_timeout(1000)
                booking_option = page.locator('[role="option"]:has-text("booking"), option[value="booking"]').first
                if await booking_option.count() > 0:
                    await booking_option.click()
                    await page.wait_for_timeout(2000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/10_booking_stage.png", full_page=True)
                    print("Captured: 10_booking_stage.png")
            
            # 10. Console tab - booking actions (slot selection, coordinator assignment)
            print("Checking Console tab for booking...")
            console_tab = page.locator('button:has-text("Console"), [role="tab"]:has-text("Console")').first
            if await console_tab.count() > 0:
                await console_tab.click()
                await page.wait_for_timeout(3000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/11_console_booking.png", full_page=True)
                print("Captured: 11_console_booking.png")
                
                # Look for slot picker
                slot_picker = page.locator('input[type="datetime-local"], input[placeholder*="Slot"], input[placeholder*="slot"]').first
                if await slot_picker.count() > 0:
                    await slot_picker.fill("2026-12-10T10:00")
                    await page.wait_for_timeout(1000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/12_slot_selection.png", full_page=True)
                    print("Captured: 12_slot_selection.png")
            
            # 11. Transition to deployment stage
            print("Transitioning to deployment stage...")
            stage_select = page.locator('select[name*="stage"], [role="combobox"]:has-text("Stage")').first
            if await stage_select.count() > 0:
                await stage_select.click()
                await page.wait_for_timeout(1000)
                deploy_option = page.locator('[role="option"]:has-text("deployment"), option[value="deployment"]').first
                if await deploy_option.count() > 0:
                    await deploy_option.click()
                    await page.wait_for_timeout(2000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/13_deployment_stage.png", full_page=True)
                    print("Captured: 13_deployment_stage.png")
            
            # 12. Dispatch board / Field staff view
            print("Checking Dispatch board...")
            await page.goto("http://localhost:3002/field", wait_until="networkidle")
            await page.wait_for_timeout(5000)
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/14_dispatch_board.png", full_page=True)
            print("Captured: 14_dispatch_board.png")
            
            # 13. My Visits (field staff view)
            print("Checking My Visits...")
            await page.goto("http://localhost:3002/my-visits", wait_until="networkidle")
            await page.wait_for_timeout(5000)
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/15_my_visits.png", full_page=True)
            print("Captured: 15_my_visits.png")
            
            # 14. Transition to completion
            print("Transitioning to completion stage...")
            await page.goto(page.url.replace('/my-visits', '/cases'), wait_until="networkidle")
            await page.wait_for_timeout(3000)
            case_rows = await page.locator('tr.click').all()
            if case_rows:
                await case_rows[0].click()
                await page.wait_for_load_state("networkidle")
                await page.wait_for_timeout(3000)
                
                stage_select = page.locator('select[name*="stage"], [role="combobox"]:has-text("Stage")').first
                if await stage_select.count() > 0:
                    await stage_select.click()
                    await page.wait_for_timeout(1000)
                    completion_option = page.locator('[role="option"]:has-text("completion"), option[value="completion"]').first
                    if await completion_option.count() > 0:
                        await completion_option.click()
                        await page.wait_for_timeout(2000)
                        await page.screenshot(path=f"{SCREENSHOTS_DIR}/16_completion_stage.png", full_page=True)
                        print("Captured: 16_completion_stage.png")
            
            # 15. Checklist/Assessment at completion
            print("Checking Checklist tab...")
            checklist_tab = page.locator('button:has-text("Checklist"), [role="tab"]:has-text("Checklist")').first
            if await checklist_tab.count() > 0:
                await checklist_tab.click()
                await page.wait_for_timeout(3000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/17_checklist_assessment.png", full_page=True)
                print("Captured: 17_checklist_assessment.png")
            
            # 16. Transition to payment stage
            print("Transitioning to payment stage...")
            stage_select = page.locator('select[name*="stage"], [role="combobox"]:has-text("Stage")').first
            if await stage_select.count() > 0:
                await stage_select.click()
                await page.wait_for_timeout(1000)
                payment_option = page.locator('[role="option"]:has-text("payment"), option[value="payment"]').first
                if await payment_option.count() > 0:
                    await payment_option.click()
                    await page.wait_for_timeout(2000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/18_payment_stage.png", full_page=True)
                    print("Captured: 18_payment_stage.png")
            
            # 17. Console - payment collection
            print("Checking Console for payment...")
            console_tab = page.locator('button:has-text("Console"), [role="tab"]:has-text("Console")').first
            if await console_tab.count() > 0:
                await console_tab.click()
                await page.wait_for_timeout(3000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/19_console_payment.png", full_page=True)
                print("Captured: 19_console_payment.png")
                
                # Look for payment button
                pay_btn = page.locator('button:has-text("Payment"), button:has-text("Collect"), button:has-text("Receive")').first
                if await pay_btn.count() > 0:
                    await pay_btn.click()
                    await page.wait_for_timeout(2000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/20_payment_modal.png", full_page=True)
                    print("Captured: 20_payment_modal.png")
            
            # 18. Transition to closure
            print("Transitioning to closure stage...")
            stage_select = page.locator('select[name*="stage"], [role="combobox"]:has-text("Stage")').first
            if await stage_select.count() > 0:
                await stage_select.click()
                await page.wait_for_timeout(1000)
                closure_option = page.locator('[role="option"]:has-text("closure"), option[value="closure"]').first
                if await closure_option.count() > 0:
                    await closure_option.click()
                    await page.wait_for_timeout(2000)
                    await page.screenshot(path=f"{SCREENSHOTS_DIR}/21_closure_stage.png", full_page=True)
                    print("Captured: 21_closure_stage.png")
            
            # 19. Final closure with feedback
            print("Checking closure actions...")
            console_tab = page.locator('button:has-text("Console"), [role="tab"]:has-text("Console")').first
            if await console_tab.count() > 0:
                await console_tab.click()
                await page.wait_for_timeout(3000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/22_console_closure.png", full_page=True)
                print("Captured: 22_console_closure.png")
            
            # 20. Stage history timeline
            print("Checking case timeline/history...")
            timeline_tab = page.locator('button:has-text("Timeline"), button:has-text("History"), [role="tab"]:has-text("Timeline")').first
            if await timeline_tab.count() > 0:
                await timeline_tab.click()
                await page.wait_for_timeout(2000)
                await page.screenshot(path=f"{SCREENSHOTS_DIR}/23_timeline_history.png", full_page=True)
                print("Captured: 23_timeline_history.png")
            
        except Exception as e:
            print(f"Error during capture: {e}")
            await page.screenshot(path=f"{SCREENSHOTS_DIR}/error_state.png", full_page=True)
        
        await browser.close()
        print(f"\nAll screenshots saved to {SCREENSHOTS_DIR}/")

if __name__ == "__main__":
    asyncio.run(capture_workflow())